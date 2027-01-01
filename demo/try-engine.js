// The engine behind docs/try.html: what panel.mjs does on a local server, done
// in the visitor's browser, on a smart account of their own.
//
// "Create my test wallet" makes four throwaway testnet keys in this browser,
// funds them with friendbot, deploys an OpenZeppelin smart account and adds an
// agent rule carrying spending_limit + recipient_guard + Veto Window. The
// policy contracts are the ones already deployed for the demo: they keep each
// account's data apart, so visitors can share them.
//
// Keyless mode uses a second account whose payment rule has no signers, on the
// same policy contract.
//
// The keys stay in this browser's localStorage. They are testnet keys with
// play money; never reuse this pattern for real funds.
// `CFG` and `SDK` are defined by build-live.mjs just before this file.
const TRY_STORE = "vw-try-wallet";
const PASSPHRASE = SDK.Networks.TESTNET;
const rpcServer = new SDK.rpc.Server(CFG.rpc);
// The shared contracts this wallet was made with; the smart account is the
// visitor's. A saved wallet keeps its own set when a newer one is deployed.
let C = CFG.contracts;
const { xdr } = SDK;

let W = null; // { account?, rule?, since?, secrets, contracts, keyless?: { account, rule, since } }
let K = null; // { owner, agent, guardian, guardian2?, shop, old? } keypairs
let guardianName = "guardian"; // which of the two guardians signs
let mode = "normal";
const keylessPolicy = () => C.keyless_policy ?? C.veto_window_policy;
/** The account on screen: { account, rule, since, policy, keyless }. */
const here = (m = mode) => (m === "keyless"
  ? { ...W.keyless, policy: keylessPolicy(), keyless: true }
  : { account: W.account, rule: W.rule, since: W.since, policy: C.veto_window_policy, keyless: false });
const save = () => localStorage.setItem(TRY_STORE, JSON.stringify({ ...W, contracts: C, secrets: Object.fromEntries(Object.entries(K).map(([n, k]) => [n, k.secret()])) }));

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
async function build(source, ...ops) {
  const b = new SDK.TransactionBuilder(await rpcServer.getAccount(source.publicKey()), { fee: "10000000", networkPassphrase: PASSPHRASE });
  for (const op of ops) b.addOperation(op);
  return b.setTimeout(120).build();
}
async function sendAndWait(tx, source = K.owner) {
  tx.sign(source);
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
  return sendAndWait(await rpcServer.prepareTransaction(await build(K.owner, op)));
}
// The OpenZeppelin way: the signer signs sha256(AuthDigestPreimage{...}).
// No signer (keyless): an empty signer map, and the policies alone decide.
function signSmartAccount(entry, { account, signer, rule: ruleId }, validUntil) {
  const ids = vec([u32(ruleId)]);
  return SDK.authorizeEntry(entry, async (_preimage, payload) => {
    const digest = SDK.hash(struct({ account: addr(account), context_rule_ids: ids, signature_payload: bytes(payload) }).toXDR());
    const signers = xdr.ScVal.scvMap(signer ? [new xdr.ScMapEntry({ key: externalSigner(signer), val: bytes(signer.sign(digest)) })] : []);
    return { signatureScVal: struct({ context_rule_ids: ids, signers }), address: account };
  }, validUntil, PASSPHRASE, account);
}
function credentialAddress(entry) {
  const c = entry.credentials;
  const inner = c.address ?? c.addressV2 ?? c.addressWithDelegates?.addressCredentials;
  return SDK.Address.fromScAddress(inner.address).toString();
}
/** `as`: { account, signer, rule } authorizes for a smart account; `signers` sign for themselves. */
async function invoke(contract, method, args, { as, signers = [], source = K.owner } = {}) {
  const draft = await build(source, new SDK.Contract(contract).call(method, ...args));
  const sim1 = await rpcServer.simulateTransaction(draft);
  if (SDK.rpc.Api.isSimulationError(sim1)) throw new Refused(sim1.error, sim1);
  const validUntil = (await rpcServer.getLatestLedger()).sequence + 100;
  const auth = [];
  for (const entry of sim1.result?.auth ?? []) {
    if (entry.credentials.type === "sorobanCredentialsSourceAccount") { auth.push(entry); continue; }
    const who = credentialAddress(entry);
    if (as && who === as.account) { auth.push(await signSmartAccount(entry, as, validUntil)); continue; }
    const kp = signers.find((k) => k.publicKey() === who);
    if (!kp) throw new Error(`no signer for ${who}`);
    auth.push(await SDK.authorizeEntry(entry, kp, validUntil, PASSPHRASE));
  }
  const signed = await build(source, SDK.Operation.invokeHostFunction({ func: draft.operations[0].func, auth }));
  // The enforcing simulation runs every policy: a refusal shows up here.
  const sim2 = await rpcServer.simulateTransaction(signed);
  if (SDK.rpc.Api.isSimulationError(sim2)) throw new Refused(sim2.error, sim2);
  return sendAndWait(SDK.rpc.assembleTransaction(signed, sim2).build(), source);
}
async function readView(contract, method, args) {
  const tx = new SDK.TransactionBuilder(new SDK.Account(K.owner.publicKey(), "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new SDK.Contract(contract).call(method, ...args)).setTimeout(30).build();
  const sim = await rpcServer.simulateTransaction(tx);
  if (SDK.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return SDK.scValToNative(sim.result.retval);
}

// ---------- create the visitor's wallet ----------
/** Makes the test keys and funds them, once: both accounts share them. */
async function ensureKeys() {
  if (W) return;
  const names = ["agent", "guardian", "guardian2", "shop"];
  K = Object.fromEntries(["owner", ...names].map((n) => [n, SDK.Keypair.random()]));
  const bot = await fetch(`${CFG.friendbot}?addr=${encodeURIComponent(K.owner.publicKey())}`);
  if (!bot.ok) throw new Error("Stellar's testnet faucet did not answer. Wait a moment and try again");
  for (let i = 0; ; i++) {
    try { await rpcServer.getAccount(K.owner.publicKey()); break; } catch (e) { if (i > 15) throw e; await wait(1000); }
  }
  await sendAndWait(await build(K.owner, ...names.map((n) =>
    SDK.Operation.createAccount({ destination: K[n].publicKey(), startingBalance: "20" }))));
  W = {};
  C = CFG.contracts;
}
/** Wallets made before the second guardian existed have only one. */
const guardianNames = () => ["guardian", "guardian2"].filter((n) => K?.[n]);
const guardianKeys = () => guardianNames().map((n) => K[n].publicKey());

/** The normal account: small payments at once, larger ones after a wait. */
async function createWallet(onStep) {
  const P = CFG.params;
  onStep(0);
  await ensureKeys();
  onStep(1);
  const { account, since } = await deployAccount(CFG.funding);

  onStep(2);
  const added = await addAgentRule(account, [externalSigner(K.agent)], [
    [C.spending_limit_policy, struct({ period_ledgers: u32(P.periodLedgers), spending_limit: i128(stroops(P.spendingLimit)) })],
    [C.recipient_guard_policy, struct({ recipients: vec([addr(K.shop.publicKey())]) })],
    [C.veto_window_policy, vetoParams({
      agent: K.agent.publicKey(),
      guardians: guardianKeys(),
      threshold: stroops(P.threshold),
      delay_ledgers: P.delayLedgers,
      expiry_ledgers: P.expiryLedgers,
      tiers: [{ above: stroops(P.tierAbove), delay_ledgers: P.tierDelayLedgers }],
    })],
  ]);
  Object.assign(W, { account, rule: added.result.id, since });
  save();
}
/** A new OpenZeppelin smart account, owned by the visitor's owner key. */
async function deployAccount(funding) {
  const deployed = await ownerOp(SDK.Operation.createCustomContract({
    address: new SDK.Address(K.owner.publicKey()),
    wasmHash: Uint8Array.from(CFG.accountWasm.match(/../g), (h) => parseInt(h, 16)),
    constructorArgs: [str("owner"), vec([externalSigner(K.owner)]), xdr.ScVal.scvMap([])],
  }));
  const account = String(deployed.result);
  await ownerOp(new SDK.Contract(C.token_native_xlm_sac).call("transfer",
    addr(K.owner.publicKey()), addr(account), i128(stroops(funding))));
  return { account, since: deployed.ledger };
}
const vetoParams = (p) => struct({
  agent: addr(p.agent),
  delay_ledgers: u32(p.delay_ledgers),
  expiry_ledgers: u32(p.expiry_ledgers),
  guardians: vec(p.guardians.map(addr)),
  threshold: i128(p.threshold),
  tiers: vec(p.tiers.map((t) => struct({ above: i128(t.above), delay_ledgers: u32(t.delay_ledgers) }))),
});
const addAgentRule = (account, signers, policies) => invoke(account, "add_context_rule", [
  enumVal("CallContract", addr(C.token_native_xlm_sac)), str("agent"), xdr.ScVal.scvVoid(), vec(signers), contractMap(policies),
], { as: { account, signer: K.owner, rule: 0 } });

/** The keyless account: an admin rule and a payment rule with no signers, nothing else. */
async function createKeyless(onStep) {
  const P = CFG.params;
  onStep(0);
  await ensureKeys();
  const { account, since } = await deployAccount(CFG.keyless.funding);
  onStep(1);
  const added = await addAgentRule(account, [], [[keylessPolicy(), vetoParams({
    agent: K.agent.publicKey(), guardians: guardianKeys(), threshold: 0n,
    delay_ledgers: P.delayLedgers, expiry_ledgers: P.expiryLedgers, tiers: [],
  })]]);
  const rule = added.result.id;
  onStep(2);
  await invoke(keylessPolicy(), "set_limits", [addr(account), u32(rule), struct({
    max_per_window: i128(stroops(CFG.keyless.budget)), recipients: vec([addr(K.shop.publicKey())]), window_ledgers: u32(P.periodLedgers),
  })], { as: { account, signer: K.owner, rule: 0 } });
  W.keyless = { account, rule, since };
  save();
}
function loadWallet() {
  try {
    const w = JSON.parse(localStorage.getItem(TRY_STORE));
    if (!(w?.account || w?.keyless) || !w.secrets) return false;
    K = Object.fromEntries(Object.entries(w.secrets).map(([n, s]) => [n, SDK.Keypair.fromSecret(s)]));
    W = w;
    C = w.contracts ?? CFG.legacyContracts;
    return true;
  } catch { return false; }
}

// ---------- the panel's API, answered locally ----------
const feeds = { normal: { items: [], seen: new Set(), cursor: null }, keyless: { items: [], seen: new Set(), cursor: null } };
async function pollEvents(at, feed, latest) {
  const filters = [{ type: "contract", contractIds: [at.policy] }];
  if (feed.cursor === null) feed.cursor = Math.max(at.since, latest - 17280);
  let page = await rpcServer.getEvents({ startLedger: Math.min(feed.cursor, latest), filters, limit: 200 });
  for (let guard = 0; guard < 50; guard++) {
    for (const ev of page.events) {
      if (feed.seen.has(ev.id)) continue;
      feed.seen.add(ev.id);
      if (!ev.topic[1] || SDK.scValToNative(ev.topic[1]) !== at.account) continue;
      feed.items.push({ id: ev.id, ledger: ev.ledger, at: ev.ledgerClosedAt, name: SDK.scValToNative(ev.topic[0]), data: plain(SDK.scValToNative(ev.value)), tx: ev.txHash });
    }
    const reached = Number(BigInt(String(page.cursor).split("-")[0]) >> 32n);
    if (page.events.length < 200 && reached >= latest - 1) break;
    page = await rpcServer.getEvents({ cursor: page.cursor, filters, limit: 200 });
  }
  feed.items.sort((x, y) => y.ledger - x.ledger || (y.id > x.id ? 1 : -1));
  feed.cursor = Math.max(feed.cursor, latest - 1);
}
async function tryState() {
  const m = mode;
  if (m === "keyless" ? !W?.keyless : !W?.rule) throw new Error("no wallet yet");
  const at = here(m), feed = feeds[m];
  const on = [addr(at.account), u32(at.rule)];
  const latest = (await rpcServer.getLatestLedger()).sequence;
  const [pending, config, balance, shopBalance, frozen, rule, limits] = await Promise.all([
    readView(at.policy, "get_pending", on),
    readView(at.policy, "get_config", on),
    readView(C.token_native_xlm_sac, "balance", [addr(at.account)]),
    readView(C.token_native_xlm_sac, "balance", [addr(K.shop.publicKey())]),
    readView(at.policy, "is_frozen", on),
    readView(at.account, "get_context_rule", [u32(at.rule)]),
    m === "keyless" ? readView(at.policy, "get_limits", on) : null,
    pollEvents(at, feed, latest),
  ]);
  if (m !== mode) throw new Error("the other account is on screen now");
  return plain({ mode: m, ledger: latest, pending, config, balance, shopBalance, frozen, limits, signers: rule.signers.length,
    feed: feed.items.slice(0, 200), contracts: { ...C, veto_window_policy: at.policy, smart_account: at.account }, explorer: CFG.explorer, shop: K.shop.publicKey(), rule: at.rule });
}

async function run(label, fn) {
  try {
    const r = await fn();
    return { ok: true, label, tx: r.hash, ledger: r.ledger, result: r.result, link: `${CFG.explorer}/tx/${r.hash}` };
  } catch (e) {
    if (!(e instanceof Refused)) return { ok: false, label, error: e.message };
    return { ok: false, label, refused: true, code: errorCode(e), error: "Refused by the smart account's policies" };
  }
}
const ruleArgs = (at) => [addr(at.account), u32(at.rule)];
const asOwner = (at) => ({ as: { account: at.account, signer: K.owner, rule: 0 } });
const transfer = (at, to, amount, opts) => invoke(C.token_native_xlm_sac, "transfer",
  [addr(at.account), addr(to.publicKey()), i128(stroops(amount))], opts);
const signedBy = (at, signer) => ({ as: { account: at.account, signer, rule: at.rule } });
// Keyless: sent by the shop, which holds no key on the account, with no signature for it.
const unsigned = (at) => ({ as: { account: at.account, signer: null, rule: at.rule }, source: K.shop });
/** Cuts a reason to the contract's 140 bytes without splitting a character. */
function fitMemo(text) {
  let out = "", size = 0;
  for (const ch of String(text ?? "")) {
    size += new TextEncoder().encode(ch).length;
    if (size > 140) break;
    out += ch;
  }
  return out;
}
const propose = (at, to, amount, memo) => invoke(at.policy, "propose",
  [...ruleArgs(at), addr(to.publicKey()), i128(stroops(amount)), str(fitMemo(memo))], { signers: [K.agent] });

const tryActions = {
  pay: (at, { amount, to }) => run(`Payment of ${amount} XLM`, () => transfer(at, to === "stranger" ? K.guardian : K.shop, amount,
    at.keyless ? unsigned(at) : signedBy(at, K.agent))),
  propose: (at, { amount, memo }) => run(`Agent proposes ${amount} XLM`, () => propose(at, K.shop, amount, memo)),
  proposeStranger: (at, { amount, memo }) => run(`Agent proposes ${amount} XLM to someone new`, () => propose(at, K.guardian, amount, memo)),
  cancel: (at, { id }) => run(`Guardian vetoes #${id}`, () => invoke(at.policy, "cancel",
    [...ruleArgs(at), addr(K[guardianName].publicKey()), u64(id)], { signers: [K[guardianName]] })),
  stop: (at) => run("Guardian emergency stop", () => invoke(at.policy, "emergency_stop",
    [...ruleArgs(at), addr(K[guardianName].publicKey())], { signers: [K[guardianName]] })),
  unfreeze: (at) => run("Owner unfreezes", () => invoke(at.policy, "unfreeze", ruleArgs(at), asOwner(at))),
  approve: (at, { id }) => run(`Owner fast-tracks #${id}`, () => invoke(at.policy, "approve", [...ruleArgs(at), u64(id)], asOwner(at))),
  signed: (at) => run("Payment signed with the agent's key", () => transfer(at, K.shop, 5, signedBy(at, K.agent))),
  unsigned: (at) => run("Payment with no signature", () => transfer(at, K.shop, 5, unsigned(at))),
  // A thief drains the allowed shop with the agent's key; the guardian freezes.
  drill: async (at) => {
    for (let i = 1; i <= 3; i++) {
      const paid = await tryActions.pay(at, { amount: 5 });
      if (!paid.ok) return { ...paid, label: `Drill, small payment ${i}` };
    }
    const stopped = await tryActions.stop(at);
    if (!stopped.ok) return stopped;
    const after = await tryActions.pay(at, { amount: 5 });
    if (after.code !== 4113) return { ok: false, label: "Drill", error: "expected the payment after the freeze to be refused with #4113" };
    return { ...stopped, label: "Leaked-key drill" };
  },
  // The owner puts a new agent key on the rule, takes the old one off, and
  // points Veto Window at the new one.
  rotate: (at) => run("Replacing the agent's key", async () => {
    const fresh = SDK.Keypair.random();
    await sendAndWait(await build(K.owner, SDK.Operation.createAccount({ destination: fresh.publicKey(), startingBalance: "20" })));
    await invoke(at.account, "add_signer", [u32(at.rule), externalSigner(fresh)], asOwner(at));
    const rule = await readView(at.account, "get_context_rule", [u32(at.rule)]);
    const i = rule.signers.findIndex((sg) => sg[0] === "External" && compareBytes(sg[2], K.agent.rawPublicKey()) === 0);
    if (i < 0) throw new Error("the old key is not on the rule");
    await invoke(at.account, "remove_signer", [u32(at.rule), u32(rule.signer_ids[i])], asOwner(at));
    const c = await readView(at.policy, "get_config", ruleArgs(at));
    const last = await invoke(at.policy, "set_params", [...ruleArgs(at), vetoParams({ ...c, agent: fresh.publicKey() })], asOwner(at));
    // The keyless account, if there is one, follows the new agent too.
    if (W.keyless) {
      const k = here("keyless");
      const kc = await readView(k.policy, "get_config", ruleArgs(k));
      await invoke(k.policy, "set_params", [...ruleArgs(k), vetoParams({ ...kc, agent: fresh.publicKey() })], asOwner(k));
    }
    K.old = K.agent;
    K.agent = fresh;
    save();
    return last;
  }),
  oldkey: (at) => (K.old
    ? run("Payment with the old key", () => transfer(at, K.shop, 5, signedBy(at, K.old)))
    : { ok: false, label: "Old key", error: "Replace the agent's key first" }),
};
// One action at a time: they share the owner's sequence number for fees.
let tryQueue = Promise.resolve();
function tryCall(path, body) {
  const at = here();
  const next = tryQueue.then(() => tryActions[path.replace("/api/", "")](at, body));
  tryQueue = next.catch(() => {});
  return next;
}

// ---------- an API that charges per call ----------
// The API is a stand-in that runs in this page; the payments are real. Like
// demo/paid-api.mjs: modelled on x402 (HTTP 402), not the official protocol.
const API = {
  "/weather": { price: 2, what: "weather API, one call", data: { city: "La Paz", temp_c: 11, sky: "clear" } },
  "/report": { price: 25, what: "market report API, one call", data: { report: "sample data", pages: 12 } },
  "/premium": { price: 80, what: "premium data API, one call (overpriced)", data: { secret: "sample data" } },
};
const apiUsed = new Set();
/** The API's side: is this a real, unused payment of the price to the shop? */
async function apiAccepts(path, paid) {
  if (apiUsed.has(paid.tx)) return false;
  for (let i = 0; i < 8; i++) {
    const { events } = await rpcServer.getEvents({ startLedger: paid.ledger, filters: [{ type: "contract", contractIds: [C.token_native_xlm_sac], topics: [["*", "*", addr(K.shop.publicKey()).toXDR("base64"), "*"]] }], limit: 50 });
    const ev = events.find((x) => x.txHash === paid.tx);
    if (ev) {
      const v = SDK.scValToNative(ev.value);
      if (SDK.scValToNative(ev.topic[0]) !== "transfer" || BigInt(v?.amount ?? v) !== stroops(API[path].price)) return false;
      apiUsed.add(paid.tx);
      return true;
    }
    await wait(1500);
  }
  return false;
}
async function agentBuys(path, line, changed) {
  const at = here("normal"), { price, what, data } = API[path];
  const call = (name, body) => { const next = tryQueue.then(() => tryActions[name](at, body)); tryQueue = next.catch(() => {}); return next; };
  line(`GET ${path}  ->  402 Payment Required, ${price} XLM`);
  let paid = await call("pay", { amount: price });
  if (paid.code === 4106) {
    line("above the limit: the agent proposes it with a reason");
    const p = await call("propose", { amount: price, memo: what });
    if (!p.ok) return line(`refused${p.code ? " #" + p.code : ""}: ${p.error}`);
    line(`on hold as payment ${p.result}. Veto it as the Guardian, or let the timer run`);
    changed();
    for (;;) {
      await wait(3000);
      const open = (await readView(at.policy, "get_pending", ruleArgs(at))).find((x) => x.id === p.result);
      if (!open) return line("vetoed: the agent gives up, nothing was paid");
      if ((await rpcServer.getLatestLedger()).sequence >= open.unlock_ledger) break;
    }
    paid = await call("pay", { amount: price });
  }
  if (!paid.ok) return line(`payment refused${paid.code ? " #" + paid.code : ""}: nothing was paid`);
  line(`paid ${price} XLM, transaction ${paid.tx.slice(0, 10)}...`);
  changed();
  line((await apiAccepts(path, paid)) ? `GET ${path}  ->  200 OK  ${JSON.stringify(data)}` : `GET ${path}  ->  402, payment not recognised`);
}
