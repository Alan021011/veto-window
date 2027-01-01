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

let W = null; // { account?, rule?, since?, secrets, contracts, usd?: { rule, since, token }, keyless?: { account, rule, since }, off?: [guardian names] }
let K = null; // { owner, agent, guardian, guardian2?..., shop, old?, next? } keypairs
let guardianName = "guardian"; // which guardian signs
let mode = "normal";
const keylessPolicy = () => C.keyless_policy ?? C.veto_window_policy;
/**
 * What is on screen: { account, rule, since, policy, token, unit, keyless }.
 * "normal" and "usd" are two rules of one smart account, one per asset.
 */
const here = (m = mode) => ({
  policy: C.veto_window_policy, token: C.token_native_xlm_sac, unit: "XLM", keyless: false,
  ...(m === "keyless" ? { ...W.keyless, policy: keylessPolicy(), keyless: true }
    : m === "usd" ? { account: W.account, ...W.usd, unit: USD }
      : { account: W.account, rule: W.rule, since: W.since }),
});
const USD = "TUSD";
/** The agent's rules on the normal account, one per asset. */
const agentRules = () => [W.rule && here("normal"), W.usd && here("usd")].filter(Boolean);
const allRules = () => [...agentRules(), ...(W.keyless ? [here("keyless")] : [])];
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
    if (res.status === "FAILED") throw Object.assign(new Error("the rules or the account changed while the payment was on its way, and Stellar stopped it"), { tx: sent.hash });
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
async function invoke(contract, method, args, { as, signers = [], source = K.owner, dryRun = false } = {}) {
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
  if (dryRun) return null;
  return sendAndWait(SDK.rpc.assembleTransaction(signed, sim2).build(), source);
}
const readView = async (...call) => SDK.scValToNative(await readRaw(...call));
async function readRaw(contract, method, args) {
  const tx = new SDK.TransactionBuilder(new SDK.Account(K.owner.publicKey(), "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new SDK.Contract(contract).call(method, ...args)).setTimeout(30).build();
  const sim = await rpcServer.simulateTransaction(tx);
  if (SDK.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return sim.result.retval;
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
const MAX_GUARDIANS = 5; // the contract's limit
/** Active guardians. Keys of removed ones are kept: they may be a payee. */
const guardianNames = () => Object.keys(K ?? {}).filter((n) => /^guardian\d?$/.test(n) && !W?.off?.includes(n)).sort();
const guardianKeys = () => guardianNames().map((n) => K[n].publicKey());

/** The normal account: small payments at once, larger ones after a wait. */
async function createWallet(onStep) {
  const P = CFG.params;
  onStep(0);
  await ensureKeys();
  onStep(1);
  const { account, since } = await deployAccount(CFG.funding);

  onStep(2);
  const added = await addAgentRule(account, [externalSigner(K.agent)], agentPolicies());
  Object.assign(W, { account, rule: added.result.id, since });
  save();
}
/** What an agent rule carries: a daily limit, an allowlist and Veto Window. */
const agentPolicies = () => {
  const P = CFG.params;
  return [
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
  ];
};
/**
 * A second asset on the same account: test dollars issued by the visitor's own
 * owner key, and a second agent rule for that token with its own limits.
 */
const createUsd = (onStep) => queued(async () => {
  onStep(0);
  const asset = new SDK.Asset(USD, K.owner.publicKey());
  const token = asset.contractId(PASSPHRASE);
  const trust = await build(K.owner, SDK.Operation.changeTrust({ asset, source: K.shop.publicKey() }));
  trust.sign(K.shop);
  await sendAndWait(trust);
  try {
    await readView(token, "decimals", []); // already deployed by an earlier try
  } catch {
    await ownerOp(SDK.Operation.createStellarAssetContract({ asset }));
  }
  if (BigInt(await readView(token, "balance", [addr(W.account)]).catch(() => 0)) === 0n) {
    await ownerOp(new SDK.Contract(token).call("mint", addr(W.account), i128(stroops(CFG.funding))));
  }
  onStep(1);
  const added = await addAgentRule(W.account, [externalSigner(K.agent)], agentPolicies(), token);
  W.usd = { rule: added.result.id, since: added.ledger, token };
  save();
});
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
const addAgentRule = (account, signers, policies, token = C.token_native_xlm_sac) => invoke(account, "add_context_rule", [
  enumVal("CallContract", addr(token)), str("agent"), xdr.ScVal.scvVoid(), vec(signers), contractMap(policies),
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
const feeds = Object.fromEntries(["normal", "usd", "keyless"].map((m) => [m, { items: [], seen: new Set(), cursor: null }]));
async function pollEvents(at, feed, latest) {
  const filters = [{ type: "contract", contractIds: [at.policy] }];
  if (feed.cursor === null) feed.cursor = Math.max(at.since, latest - 17280);
  let page = await rpcServer.getEvents({ startLedger: Math.min(feed.cursor, latest), filters, limit: 200 });
  for (let guard = 0; guard < 50; guard++) {
    for (const ev of page.events) {
      if (feed.seen.has(ev.id)) continue;
      feed.seen.add(ev.id);
      if (!ev.topic[1] || SDK.scValToNative(ev.topic[1]) !== at.account || SDK.scValToNative(ev.topic[2]) !== at.rule) continue;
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
  if (!(m === "normal" ? W?.rule : W?.[m])) throw new Error("no wallet yet");
  const at = here(m), feed = feeds[m];
  const on = [addr(at.account), u32(at.rule)];
  const latest = (await rpcServer.getLatestLedger()).sequence;
  const [pending, config, balance, shopBalance, frozen, rule, limits, daily, recipients] = await Promise.all([
    readView(at.policy, "get_pending", on),
    readView(at.policy, "get_config", on),
    readView(at.token, "balance", [addr(at.account)]),
    readView(at.token, "balance", [addr(K.shop.publicKey())]),
    readView(at.policy, "is_frozen", on),
    readView(at.account, "get_context_rule", [u32(at.rule)]),
    at.keyless ? readView(at.policy, "get_limits", on) : null,
    at.keyless ? null : readView(C.spending_limit_policy, "get_spending_limit_data", [u32(at.rule), addr(at.account)]),
    at.keyless ? null : readView(C.recipient_guard_policy, "get_recipients", [u32(at.rule), addr(at.account)]),
    pollEvents(at, feed, latest),
  ]);
  if (m !== mode) throw new Error("the other account is on screen now");
  return plain({ mode: m, ledger: latest, pending, config, balance, shopBalance, frozen, limits, daily: daily?.spending_limit, recipients, unit: at.unit, stranger: K.guardian.publicKey(), signers: rule.signers.length,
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
const transfer = (at, to, amount, opts) => invoke(at.token, "transfer",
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

const freezeRule = (r, name, source = K.owner) => invoke(r.policy, "emergency_stop",
  [...ruleArgs(r), addr(K[name].publicKey())], { signers: [K[name]], source });
/** Runs `change` on every rule of the agent whose frozen state is `frozen`. */
async function eachRule(at, frozen, change) {
  let last = null;
  for (const r of at.keyless ? [at] : agentRules()) {
    if (await readView(r.policy, "is_frozen", ruleArgs(r)) === frozen) last = await change(r);
  }
  if (!last) throw new Error(frozen ? "the agent is not frozen" : "the agent is already frozen");
  return last;
}
async function changeParams(r, change) {
  const c = await readView(r.policy, "get_config", ruleArgs(r));
  return invoke(r.policy, "set_params", [...ruleArgs(r), vetoParams({ ...c, ...change })], asOwner(r));
}
async function setGuardians(names) {
  let last = null;
  for (const r of allRules()) last = await changeParams(r, { guardians: names.map((n) => K[n].publicKey()) });
  W.off = Object.keys(K).filter((n) => /^guardian\d?$/.test(n) && !names.includes(n));
  if (!names.includes(guardianName)) guardianName = names[0];
  save();
  return last;
}

const tryActions = {
  pay: (at, { amount, to }) => run(`Payment of ${amount} ${at.unit}`, () => transfer(at, to === "stranger" ? K.guardian : K.shop, amount,
    at.keyless ? unsigned(at) : signedBy(at, K.agent))),
  propose: (at, { amount, memo }) => run(`Agent proposes ${amount} ${at.unit}`, () => propose(at, K.shop, amount, memo)),
  proposeStranger: (at, { amount, memo }) => run(`Agent proposes ${amount} ${at.unit} to someone new`, () => propose(at, K.guardian, amount, memo)),
  cancel: (at, { id }) => run(`Guardian vetoes #${id}`, () => invoke(at.policy, "cancel",
    [...ruleArgs(at), addr(K[guardianName].publicKey()), u64(id)], { signers: [K[guardianName]] })),
  // The agent has one rule per asset: freezing it means freezing all of them.
  stop: (at) => run("Guardian emergency stop", () => eachRule(at, false, (r) => freezeRule(r, guardianName))),
  unfreeze: (at) => run("Owner unfreezes", () => eachRule(at, true, (r) => invoke(r.policy, "unfreeze", ruleArgs(r), asOwner(r)))),
  approve: (at, { id }) => run(`Owner fast-tracks #${id}`, () => invoke(at.policy, "approve", [...ruleArgs(at), u64(id)], asOwner(at))),
  signed: (at) => run("Payment signed with the agent's key", () => transfer(at, K.shop, 5, signedBy(at, K.agent))),
  unsigned: (at) => run("Payment with no signature", () => transfer(at, K.shop, 5, unsigned(at))),
  // The owner puts a new agent key on every rule, takes the old one off, and
  // points Veto Window at the new one. Each step is skipped if an earlier,
  // interrupted try already did it.
  rotate: () => run("Replacing the agent's key", async () => {
    if (!K.next) { K.next = SDK.Keypair.random(); save(); }
    const fresh = K.next;
    try { await rpcServer.getAccount(fresh.publicKey()); } catch {
      await sendAndWait(await build(K.owner, SDK.Operation.createAccount({ destination: fresh.publicKey(), startingBalance: "20" })));
    }
    let last = null;
    for (const r of agentRules()) {
      const find = (rule, kp) => rule.signers.findIndex((sg) => sg[0] === "External" && compareBytes(sg[2], kp.rawPublicKey()) === 0);
      const read = () => readView(r.account, "get_context_rule", [u32(r.rule)]);
      if (find(await read(), fresh) < 0) await invoke(r.account, "add_signer", [u32(r.rule), externalSigner(fresh)], asOwner(r));
      const rule = await read(), old = find(rule, K.agent);
      if (old >= 0) await invoke(r.account, "remove_signer", [u32(r.rule), u32(rule.signer_ids[old])], asOwner(r));
    }
    // The keyless account, if there is one, follows the new agent too.
    for (const r of allRules()) last = await changeParams(r, { agent: fresh.publicKey() });
    K.old = K.agent;
    K.agent = fresh;
    delete K.next;
    save();
    return last;
  }),
  rules: (at, { threshold, delay, tierAbove, tierDelay, expiry, daily }) => run("Changing the rules", async () => {
    let last = await changeParams(at, {
      threshold: stroops(threshold), delay_ledgers: delay, expiry_ledgers: expiry,
      tiers: tierAbove ? [{ above: stroops(tierAbove), delay_ledgers: tierDelay }] : [],
    });
    const now = await readView(C.spending_limit_policy, "get_spending_limit_data", [u32(at.rule), addr(at.account)]);
    if (stroops(daily) !== BigInt(now.spending_limit)) {
      // OpenZeppelin's policy takes the whole rule, as the account stores it.
      const rule = await readRaw(at.account, "get_context_rule", [u32(at.rule)]);
      last = await invoke(C.spending_limit_policy, "set_spending_limit", [i128(stroops(daily)), rule, addr(at.account)], asOwner(at));
    }
    return last;
  }),
  allow: (at, { on }) => run(on ? "Adding to the allowlist" : "Removing from the allowlist", () => invoke(C.recipient_guard_policy,
    on ? "add_recipient" : "remove_recipient", [addr(K.guardian.publicKey()), u32(at.rule), addr(at.account)], asOwner(at))),
  addGuardian: () => run("Adding a guardian", async () => {
    const active = guardianNames();
    if (active.length >= MAX_GUARDIANS) throw new Error(`a rule takes ${MAX_GUARDIANS} guardians at most`);
    const name = ["guardian", "guardian2", "guardian3", "guardian4", "guardian5"].find((n) => !active.includes(n));
    if (!K[name]) {
      const fresh = SDK.Keypair.random();
      await sendAndWait(await build(K.owner, SDK.Operation.createAccount({ destination: fresh.publicKey(), startingBalance: "20" })));
      K[name] = fresh;
      W.off = [...(W.off ?? []), name]; // not a guardian until the contract says so
      save();
    }
    return setGuardians([...active, name]);
  }),
  removeGuardian: (_at, { name }) => run("Removing a guardian", () => {
    const left = guardianNames().filter((n) => n !== name);
    if (!left.length) throw new Error("a rule needs at least one guardian");
    return setGuardians(left);
  }),
  oldkey: (at) => (K.old
    ? run("Payment with the old key", () => transfer(at, K.shop, 5, signedBy(at, K.old)))
    : { ok: false, label: "Old key", error: "Replace the agent's key first" }),
};
// One action at a time: they share the owner's sequence number for fees.
let tryQueue = Promise.resolve();
function queued(fn) {
  const next = tryQueue.then(fn);
  tryQueue = next.catch(() => {});
  return next;
}
function tryCall(path, body) {
  const at = here();
  return queued(() => tryActions[path.replace("/api/", "")](at, body));
}

// ---------- the watcher: a guardian that never looks away ----------
// It signs with the last guardian's key and pays its own fees, so it does not
// wait for the visitor's transactions. It runs while the page is open.
const WATCH_STORE = "vw-try-watch";
const WINDOW = 60; // ledgers, about 5 minutes
const watch = { on: false, vetoAbove: 80, burst: 3, phone: false, topic: "", ...readStore(WATCH_STORE) };
let onWatch = () => {}; // the page's listener: (line, kind)
let announced = null; // event ids already told; null until the first look
let watchFrom = 0; // payments before the watcher started do not count
function readStore(key) {
  try { return JSON.parse(localStorage.getItem(key)) ?? {}; } catch { return {}; }
}
const watcherName = () => guardianNames().at(-1);
function setWatch(change) {
  if (change.on && !watch.on) announced = null;
  Object.assign(watch, change);
  if (watch.phone && !watch.topic) {
    // Anybody who knows the topic can read it, so it has to be unguessable.
    watch.topic = "vetowindow-" + Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  localStorage.setItem(WATCH_STORE, JSON.stringify(watch));
  return watch;
}
/** A push notification through ntfy.sh, a free public service. */
async function sendAlert(message, { urgent = false, tx } = {}) {
  // A refusal by ntfy.sh comes without CORS headers, so the browser only says
  // "failed to fetch": no connection and a blocked network look the same.
  const res = await fetch("https://ntfy.sh/", { method: "POST", body: JSON.stringify({
    topic: watch.topic, title: "Veto Window", message, priority: urgent ? 5 : 3, tags: [urgent ? "rotating_light" : "moneybag"],
    ...(tx ? { click: `${CFG.explorer}/tx/${tx}` } : {}),
  }) }).catch(() => null);
  if (!res?.ok) throw new Error(res ? `ntfy.sh answered ${res.status}` : "ntfy.sh can't be reached from this network, or it blocks it. Try another connection");
}
let alertsFail = false; // said once, not with every alert
function tell(message, kind, extra = {}) {
  onWatch(message, kind, extra.tx);
  if (!watch.phone) return;
  sendAlert(message, { urgent: kind === "hold" || kind === "veto", ...extra }).then(() => { alertsFail = false; }, (e) => {
    if (!alertsFail) onWatch(`Phone alerts are not going out: ${e.message}.`, "bad");
    alertsFail = true;
  });
}
const coins = (v) => Number(BigInt(v)) / 1e7;
function eventLine(at, { name, data: d }) {
  switch (name) {
    case "proposed": return [`On hold: ${coins(d.amount)} ${at.unit}, "${d.memo || "no reason"}". Veto it if it looks wrong.`, "hold"];
    case "small_payment_allowed": return [`The agent paid ${coins(d.amount)} ${at.unit}, under the limit.`, "go"];
    case "executed": return [`Payment ${d.id} of ${coins(d.amount)} ${at.unit} went out after its wait.`, "go"];
    case "cancelled": return [`Payment ${d.id} was vetoed.`, "veto"];
    case "emergency_stop": return [`The agent's ${at.unit} rule is frozen.`, "veto"];
    case "unfrozen": return [`The owner unfroze the agent's ${at.unit} rule.`, "go"];
    default: return null;
  }
}
async function watchOnce() {
  const latest = (await rpcServer.getLatestLedger()).sequence;
  const first = announced === null, told = announced ?? new Set();
  if (first) watchFrom = latest;
  const name = watcherName(), me = K[name];
  for (const m of ["normal", "usd", "keyless"]) {
    if (!(m === "normal" ? W.rule : W[m])) continue;
    const at = here(m), feed = feeds[m];
    await pollEvents(at, feed, latest);
    for (const ev of [...feed.items].reverse()) {
      if (told.has(ev.id)) continue;
      told.add(ev.id);
      const line = first ? null : eventLine(at, ev);
      if (line) tell(...line, { tx: ev.tx });
    }
    if (watch.vetoAbove !== null) {
      for (const p of await readView(at.policy, "get_pending", ruleArgs(at))) {
        if (coins(p.amount) <= watch.vetoAbove || latest > p.expiry_ledger) continue;
        await invoke(at.policy, "cancel", [...ruleArgs(at), addr(me.publicKey()), u64(p.id)], { signers: [me], source: me });
        onWatch(`Rule: above ${watch.vetoAbove} ${at.unit}. The watcher vetoed payment ${p.id}.`, "veto");
      }
    }
    // Small payments since the last unfreeze, inside the window.
    const since = feed.items.findIndex((ev) => ev.name === "unfrozen");
    const small = (since < 0 ? feed.items : feed.items.slice(0, since))
      .filter((ev) => ev.name === "small_payment_allowed" && ev.ledger > latest - WINDOW && ev.ledger > watchFrom);
    if (watch.burst && small.length >= watch.burst) {
      let froze = false;
      // The rule under attack first, then the agent's other assets.
      for (const r of agentRules().sort((a, b) => (b.rule === at.rule) - (a.rule === at.rule))) {
        if (await readView(r.policy, "is_frozen", ruleArgs(r))) continue;
        await freezeRule(r, name, me);
        froze = true;
      }
      if (froze) onWatch(`Rule: ${small.length} small payments in 5 minutes looks like a leaked key. The watcher froze the agent.`, "veto");
    }
  }
  announced = told;
}
(async () => {
  let misses = 0;
  for (;;) {
    if (watch.on && W) {
      try {
        await watchOnce();
        misses = 0;
      } catch (e) {
        if (++misses === 3) onWatch(`The watcher can't reach Stellar: ${e.message}. Retrying.`, "bad");
      }
    }
    await wait(2500);
  }
})();

/**
 * The attack: a thief with the agent's key drains the allowed shop with small
 * payments until the contract refuses. Nobody here helps the watcher.
 */
async function attack(line, changed) {
  const at = here(), key = K.agent;
  const paid = [];
  for (let i = 0; i < 20 && watch.on && !announced; i++) await wait(500); // its first look
  for (let i = 1; i <= 10; i++) {
    const r = await run("", () => transfer(at, K.shop, 5, { ...signedBy(at, key), source: key }));
    if (r.ok) {
      paid.push(r.tx);
      line(`Thief: payment ${i} of 5 ${at.unit} went through`, "bad", r.tx);
      changed();
      continue;
    }
    if (!r.code && !r.refused) { // the freeze landed first: the thief tries again
      line(`Thief: payment ${i} did not go through. Trying again`);
      continue;
    }
    if (r.code === 4113) line(`Thief: payment ${i} was refused. The agent is frozen (#4113)`, "go");
    else line(`Thief: payment ${i} was refused${r.code ? ` (#${r.code})` : `: ${r.error}`}`, "go");
    return { lost: paid.length * 5, unit: at.unit, frozen: r.code === 4113 };
  }
  return { lost: paid.length * 5, unit: at.unit, frozen: false };
}

// ---------- files for a program of the visitor's own ----------
/** An agent or a guardian, without the other keys. Testnet play money only. */
function roleFile(kind) {
  const at = here(); // the guardian file follows the account on screen
  const base = { kind: `veto-window-${kind}`, network: "testnet", account: at.account, contracts: { ...C, veto_window_policy: at.policy }, shop: K.shop.publicKey() };
  if (kind === "agent") return { ...base, rule: W.rule, agentSecret: K.agent.secret() }; // the tools pay in XLM
  return {
    ...base, guardianSecret: K[watcherName()].secret(), rules: (at.keyless ? [at] : agentRules()).map((r) => ({ rule: r.rule, unit: r.unit })),
    watch: { vetoAbove: watch.vetoAbove, smallBurst: watch.burst, ...(watch.phone ? { ntfyTopic: watch.topic } : {}) },
  };
}

// ---------- paying an API with the official x402 protocol ----------
// Client, seller and facilitator run in this page with the official packages
// (docs/x402.js, built from x402-kit.mjs); the payments are real. Between them
// travel the same headers as over HTTP.
const API = {
  "/weather": { price: 2, what: "weather API, one call", data: { city: "La Paz", temp_c: 11, sky: "clear" } },
  "/report": { price: 25, what: "market report API, one call", data: { report: "sample data", pages: 12 } },
  "/premium": { price: 80, what: "premium data API, one call (overpriced)", data: { secret: "sample data" } },
};
let x402Kit = null;
const loadX402 = () => (x402Kit ??= new Promise((ok, fail) => {
  const s = Object.assign(document.createElement("script"), { src: "x402.js" });
  s.onload = () => ok(window.VetoX402);
  s.onerror = () => { x402Kit = null; s.remove(); fail(new Error("could not load the x402 packages")); };
  document.head.append(s);
}));
async function agentBuys(path, line, changed) {
  const at = here(), { createSeller, createBuyer } = await loadX402();
  const seller = await createSeller({
    products: Object.fromEntries(Object.entries(API).map(([p, a]) => [p, { ...a, price: stroops(a.price) }])),
    asset: at.token, payTo: K.shop.publicKey(), facilitatorSecret: K.shop.secret(), rpcUrl: CFG.rpc,
    policies: [C.veto_window_policy, C.spending_limit_policy, C.recipient_guard_policy],
  });
  const as = signedBy(at, K.agent);
  const buyer = createBuyer({ account: at.account, asset: at.token, rpcUrl: CFG.rpc, maxAmount: stroops(1000),
    authorizeEntry: (entry, until) => signSmartAccount(entry, as.as, until) });
  const header = (r) => (name) => r.headers[name.toUpperCase()] ?? null;

  const { price, what } = API[path];
  line(`GET ${path}`);
  const asked = await seller.handle(path);
  line(`${asked.status} Payment Required: ${price} ${at.unit}, scheme "exact"`, "hold");
  const required = buyer.read(header(asked));
  // Signs the payment, or says which policy refused it.
  const sign = async () => {
    try {
      return { headers: await buyer.pay(required) };
    } catch (e) {
      const why = await run("", async () => { await transfer(at, K.shop, price, { ...as, dryRun: true }); throw e; });
      return { code: why.code, error: why.error };
    }
  };
  let signed = await sign();
  if (signed.code === 4106) {
    line("Above the limit. The agent proposes it with the API's description as the reason", "hold");
    const p = await queued(() => tryActions.propose(at, { amount: price, memo: what }));
    if (!p.ok) return line(`Refused${p.code ? ` (#${p.code})` : ""}: ${p.error}`, "bad");
    line(`On hold as payment ${p.result}. Veto it as the Guardian, or let the timer run`, "hold");
    changed();
    for (;;) {
      await wait(3000);
      const open = (await readView(at.policy, "get_pending", ruleArgs(at))).find((x) => x.id === p.result);
      if (!open) return line("Vetoed. The agent gives up and nothing was paid", "bad");
      if ((await rpcServer.getLatestLedger()).sequence > open.unlock_ledger) break;
    }
    signed = await sign();
  }
  if (!signed.headers) return line(`Refused${signed.code ? ` (#${signed.code})` : `: ${signed.error}`}. Nothing was paid`, "bad");
  line("The agent signed the payment. The seller checks it and settles it on Stellar");
  const answer = await seller.handle(path, signed.headers["PAYMENT-SIGNATURE"]);
  if (answer.status !== 200) return line(`${answer.status}: ${answer.body.error}. Nothing was paid`, "bad");
  line(`200 OK: ${JSON.stringify(answer.body)}`, "go", buyer.receipt(header(answer)).transaction);
  changed();
}
/** A QR code as an SVG string. */
async function qrSvg(text) {
  const { qrcode } = await loadX402();
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
}
