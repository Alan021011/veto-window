// The engine behind docs/try.html: what panel.mjs does on a local server, done
// in the visitor's browser, on a smart account of their own.
//
// "Create my test wallet" makes four throwaway testnet keys in this browser,
// funds them with friendbot, deploys an OpenZeppelin smart account and adds an
// agent rule carrying spending_limit + recipient_guard + Veto Window. The
// policy contracts are the ones already deployed for the demo: they keep each
// account's data apart, so visitors can share them.
//
// The keys stay in this browser's localStorage. They are testnet keys with
// play money; never reuse this pattern for real funds.
// `CFG` and `SDK` are defined by build-live.mjs just before this file.
const TRY_STORE = "vw-try-wallet";
const PASSPHRASE = SDK.Networks.TESTNET;
const rpcServer = new SDK.rpc.Server(CFG.rpc);
const C = CFG.contracts; // shared contracts; the smart account is the visitor's
const { xdr } = SDK;

let W = null; // { account, rule, since, secrets }
let K = null; // { owner, agent, guardian, shop } keypairs

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const plain = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
const stroops = (n) => BigInt(Math.round(Number(n) * 1e7));

// ---------- ScVal builders (same shapes as demo/lib.mjs) ----------
const sym = (s) => xdr.ScVal.scvSymbol(s);
const u32 = (n) => xdr.ScVal.scvU32(n);
const u64 = (n) => xdr.ScVal.scvU64(BigInt(n));
const i128 = (n) => SDK.nativeToScVal(BigInt(n), { type: "i128" });
const addr = (s) => new SDK.Address(s).toScVal();
const bytes = (b) => xdr.ScVal.scvBytes(b);
const vec = (items) => xdr.ScVal.scvVec(items);
const str = (s) => xdr.ScVal.scvString(s);
const enumVal = (name, ...fields) => vec([sym(name), ...fields]);
const struct = (fields) => xdr.ScVal.scvMap(
  Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k] })));
function compareBytes(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
const contractMap = (entries) => xdr.ScVal.scvMap(
  [...entries].sort(([a], [b]) => compareBytes(addr(a).toXDR(), addr(b).toXDR()))
    .map(([k, v]) => new xdr.ScMapEntry({ key: addr(k), val: v })));
const externalSigner = (kp) => enumVal("External", addr(C.ed25519_verifier), bytes(kp.rawPublicKey()));

// ---------- transactions ----------
class Refused extends Error {
  constructor(message, sim) { super(message); this.sim = sim; }
}
function errorCode(err) {
  const m = /Error\(Contract, #(\d+)\)/.exec(err?.message ?? "");
  if (m) return Number(m[1]);
  const events = JSON.stringify(err?.sim?.events ?? [], (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  const e = /"error":\{"contract":(\d+)\}/.exec(events);
  return e ? Number(e[1]) : null;
}
async function build(...ops) {
  const b = new SDK.TransactionBuilder(await rpcServer.getAccount(K.owner.publicKey()), { fee: "10000000", networkPassphrase: PASSPHRASE });
  for (const op of ops) b.addOperation(op);
  return b.setTimeout(120).build();
}
async function sendAndWait(tx) {
  tx.sign(K.owner);
  const sent = await rpcServer.sendTransaction(tx);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") throw new Error(`Stellar did not accept the transaction (${sent.status})`);
  for (let i = 0; i < 60; i++) {
    const res = await rpcServer.getTransaction(sent.hash);
    if (res.status === "SUCCESS") return { hash: sent.hash, ledger: res.ledger, result: res.returnValue ? SDK.scValToNative(res.returnValue) : null };
    if (res.status === "FAILED") throw new Error(`transaction ${sent.hash} failed`);
    await wait(1200);
  }
  throw new Error(`transaction ${sent.hash} was not confirmed in time`);
}
/** An operation that only needs the owner's (source) signature. */
async function ownerOp(op) {
  return sendAndWait(await rpcServer.prepareTransaction(await build(op)));
}
// The OpenZeppelin way: the signer signs sha256(AuthDigestPreimage{...}).
function signSmartAccount(entry, signer, ruleId, validUntil) {
  const ids = vec([u32(ruleId)]);
  return SDK.authorizeEntry(entry, async (_preimage, payload) => {
    const digest = SDK.hash(struct({ account: addr(W.account), context_rule_ids: ids, signature_payload: bytes(payload) }).toXDR());
    const signers = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: externalSigner(signer), val: bytes(signer.sign(digest)) })]);
    return { signatureScVal: struct({ context_rule_ids: ids, signers }), address: W.account };
  }, validUntil, PASSPHRASE, W.account);
}
function credentialAddress(entry) {
  const c = entry.credentials;
  const inner = c.address ?? c.addressV2 ?? c.addressWithDelegates?.addressCredentials;
  return SDK.Address.fromScAddress(inner.address).toString();
}
/** `as`: { signer, rule } signs for the smart account; `signers` sign for themselves. */
async function invoke(contract, method, args, { as, signers = [] } = {}) {
  const draft = await build(new SDK.Contract(contract).call(method, ...args));
  const sim1 = await rpcServer.simulateTransaction(draft);
  if (SDK.rpc.Api.isSimulationError(sim1)) throw new Refused(sim1.error, sim1);
  const validUntil = (await rpcServer.getLatestLedger()).sequence + 100;
  const auth = [];
  for (const entry of sim1.result?.auth ?? []) {
    if (entry.credentials.type === "sorobanCredentialsSourceAccount") { auth.push(entry); continue; }
    const who = credentialAddress(entry);
    if (as && who === W.account) { auth.push(await signSmartAccount(entry, as.signer, as.rule, validUntil)); continue; }
    const kp = signers.find((k) => k.publicKey() === who);
    if (!kp) throw new Error(`no signer for ${who}`);
    auth.push(await SDK.authorizeEntry(entry, kp, validUntil, PASSPHRASE));
  }
  const signed = await build(SDK.Operation.invokeHostFunction({ func: draft.operations[0].func, auth }));
  // The enforcing simulation runs every policy: a refusal shows up here.
  const sim2 = await rpcServer.simulateTransaction(signed);
  if (SDK.rpc.Api.isSimulationError(sim2)) throw new Refused(sim2.error, sim2);
  return sendAndWait(SDK.rpc.assembleTransaction(signed, sim2).build());
}
async function readView(contract, method, args) {
  const tx = new SDK.TransactionBuilder(new SDK.Account(K.owner.publicKey(), "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new SDK.Contract(contract).call(method, ...args)).setTimeout(30).build();
  const sim = await rpcServer.simulateTransaction(tx);
  if (SDK.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return SDK.scValToNative(sim.result.retval);
}

// ---------- create the visitor's wallet ----------
async function createWallet(onStep) {
  const P = CFG.params;
  W = null;
  K = Object.fromEntries(["owner", "agent", "guardian", "shop"].map((n) => [n, SDK.Keypair.random()]));

  onStep(0);
  const bot = await fetch(`${CFG.friendbot}?addr=${encodeURIComponent(K.owner.publicKey())}`);
  if (!bot.ok) throw new Error("Stellar's testnet faucet did not answer. Wait a moment and try again");
  for (let i = 0; ; i++) {
    try { await rpcServer.getAccount(K.owner.publicKey()); break; } catch (e) { if (i > 15) throw e; await wait(1000); }
  }
  await sendAndWait(await build(...["agent", "guardian", "shop"].map((n) =>
    SDK.Operation.createAccount({ destination: K[n].publicKey(), startingBalance: "5" }))));

  onStep(1);
  const deployed = await ownerOp(SDK.Operation.createCustomContract({
    address: new SDK.Address(K.owner.publicKey()),
    wasmHash: Uint8Array.from(CFG.accountWasm.match(/../g), (h) => parseInt(h, 16)),
    constructorArgs: [str("owner"), vec([externalSigner(K.owner)]), xdr.ScVal.scvMap([])],
  }));
  const account = String(deployed.result);
  await ownerOp(new SDK.Contract(C.token_native_xlm_sac).call("transfer",
    addr(K.owner.publicKey()), addr(account), i128(stroops(CFG.funding))));

  onStep(2);
  W = { account };
  const added = await invoke(account, "add_context_rule", [
    enumVal("CallContract", addr(C.token_native_xlm_sac)),
    str("agent"),
    xdr.ScVal.scvVoid(),
    vec([externalSigner(K.agent)]),
    contractMap([
      [C.spending_limit_policy, struct({ period_ledgers: u32(P.periodLedgers), spending_limit: i128(stroops(P.spendingLimit)) })],
      [C.recipient_guard_policy, struct({ recipients: vec([addr(K.shop.publicKey())]) })],
      [C.veto_window_policy, struct({
        agent: addr(K.agent.publicKey()),
        delay_ledgers: u32(P.delayLedgers),
        expiry_ledgers: u32(P.expiryLedgers),
        guardians: vec([addr(K.guardian.publicKey())]),
        threshold: i128(stroops(P.threshold)),
        tiers: vec([struct({ above: i128(stroops(P.tierAbove)), delay_ledgers: u32(P.tierDelayLedgers) })]),
      })],
    ]),
  ], { as: { signer: K.owner, rule: 0 } });

  W = { account, rule: added.result.id, since: deployed.ledger, secrets: Object.fromEntries(Object.entries(K).map(([n, k]) => [n, k.secret()])) };
  localStorage.setItem(TRY_STORE, JSON.stringify(W));
  onStep(3);
}
function loadWallet() {
  try {
    const w = JSON.parse(localStorage.getItem(TRY_STORE));
    if (!w?.account || !w.secrets) return false;
    K = Object.fromEntries(Object.entries(w.secrets).map(([n, s]) => [n, SDK.Keypair.fromSecret(s)]));
    W = w;
    return true;
  } catch { return false; }
}

// ---------- the panel's API, answered locally ----------
const tryFeed = [], trySeen = new Set();
let tryCursor = null;
async function pollEvents(latest) {
  const filters = [{ type: "contract", contractIds: [C.veto_window_policy] }];
  if (tryCursor === null) tryCursor = Math.max(W.since, latest - 17280);
  let page = await rpcServer.getEvents({ startLedger: Math.min(tryCursor, latest), filters, limit: 200 });
  for (let guard = 0; guard < 50; guard++) {
    for (const ev of page.events) {
      if (trySeen.has(ev.id)) continue;
      trySeen.add(ev.id);
      if (!ev.topic[1] || SDK.scValToNative(ev.topic[1]) !== W.account) continue;
      tryFeed.push({ id: ev.id, ledger: ev.ledger, at: ev.ledgerClosedAt, name: SDK.scValToNative(ev.topic[0]), data: plain(SDK.scValToNative(ev.value)), tx: ev.txHash });
    }
    const reached = Number(BigInt(String(page.cursor).split("-")[0]) >> 32n);
    if (page.events.length < 200 && reached >= latest - 1) break;
    page = await rpcServer.getEvents({ cursor: page.cursor, filters, limit: 200 });
  }
  tryFeed.sort((x, y) => y.ledger - x.ledger || (y.id > x.id ? 1 : -1));
  tryCursor = Math.max(tryCursor, latest - 1);
}
async function tryState() {
  if (!W?.rule) throw new Error("no wallet yet");
  const on = [addr(W.account), u32(W.rule)];
  const latest = (await rpcServer.getLatestLedger()).sequence;
  const [pending, config, balance, shopBalance, frozen] = await Promise.all([
    readView(C.veto_window_policy, "get_pending", on),
    readView(C.veto_window_policy, "get_config", on),
    readView(C.token_native_xlm_sac, "balance", [addr(W.account)]),
    readView(C.token_native_xlm_sac, "balance", [addr(K.shop.publicKey())]),
    readView(C.veto_window_policy, "is_frozen", on),
    pollEvents(latest),
  ]);
  return plain({ ledger: latest, pending, config, balance, shopBalance, frozen, feed: tryFeed.slice(0, 200),
    contracts: { ...C, smart_account: W.account }, explorer: CFG.explorer, shop: K.shop.publicKey(), rule: W.rule });
}

async function run(label, fn) {
  try {
    const r = await fn();
    return { ok: true, label, tx: r.hash, link: `${CFG.explorer}/tx/${r.hash}` };
  } catch (e) {
    if (!(e instanceof Refused)) return { ok: false, label, error: e.message };
    return { ok: false, label, refused: true, code: errorCode(e), error: "Refused by the smart account's policies" };
  }
}
const ruleArgs = () => [addr(W.account), u32(W.rule)];
const asOwner = () => ({ as: { signer: K.owner, rule: 0 } });
const tryActions = {
  pay: ({ amount, to }) => run(`Agent pays ${amount} XLM`, () => invoke(C.token_native_xlm_sac, "transfer",
    [addr(W.account), addr((to === "stranger" ? K.guardian : K.shop).publicKey()), i128(stroops(amount))],
    { as: { signer: K.agent, rule: W.rule } })),
  propose: ({ amount, memo }) => run(`Agent proposes ${amount} XLM`, () => invoke(C.veto_window_policy, "propose",
    [...ruleArgs(), addr(K.shop.publicKey()), i128(stroops(amount)), str(String(memo ?? "").slice(0, 140))], { signers: [K.agent] })),
  cancel: ({ id }) => run(`Guardian vetoes #${id}`, () => invoke(C.veto_window_policy, "cancel",
    [...ruleArgs(), addr(K.guardian.publicKey()), u64(id)], { signers: [K.guardian] })),
  stop: () => run("Guardian emergency stop", () => invoke(C.veto_window_policy, "emergency_stop",
    [...ruleArgs(), addr(K.guardian.publicKey())], { signers: [K.guardian] })),
  unfreeze: () => run("Owner unfreezes", () => invoke(C.veto_window_policy, "unfreeze", ruleArgs(), asOwner())),
  approve: ({ id }) => run(`Owner fast-tracks #${id}`, () => invoke(C.veto_window_policy, "approve", [...ruleArgs(), u64(id)], asOwner())),
  // A thief drains the allowed shop with the agent's key; the guardian freezes.
  drill: async () => {
    for (let i = 1; i <= 3; i++) {
      const paid = await tryActions.pay({ amount: 5 });
      if (!paid.ok) return { ...paid, label: `Drill, small payment ${i}` };
    }
    const stopped = await tryActions.stop();
    if (!stopped.ok) return stopped;
    const after = await tryActions.pay({ amount: 5 });
    if (after.code !== 4113) return { ok: false, label: "Drill", error: "expected the payment after the freeze to be refused with #4113" };
    return { ...stopped, label: "Leaked-key drill" };
  },
};
// One action at a time: they all use the owner's sequence number for fees.
let tryQueue = Promise.resolve();
function tryCall(path, body) {
  const next = tryQueue.then(() => tryActions[path.replace("/api/", "")](body));
  tryQueue = next.catch(() => {});
  return next;
}
