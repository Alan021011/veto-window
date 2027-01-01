// Builds docs/live.html: a public, read-only live view of the demo account.
//
//   npm run build-live
//
// It takes the guardian console (panel.html) and swaps its local server for
// reads straight from the public Soroban testnet RPC, in the browser: the
// state banner, payments on hold with their countdown and reason, and the
// story of what happened. No keys, no actions: to act, run `npm run panel`.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const dep = JSON.parse(readFileSync(path.join(here, "deployed.testnet.json"), "utf8"));
let s = readFileSync(path.join(here, "panel.html"), "utf8").replace(/\r\n/g, "\n");

function swap(a, b) {
  if (!s.includes(a)) throw new Error(`build-live: panel.html changed, cannot find: ${a.slice(0, 60)}`);
  s = s.replace(a, b);
}

const CONFIG = {
  rpc: "https://soroban-testnet.stellar.org",
  explorer: "https://stellar.expert/explorer/testnet",
  contracts: dep.contracts,
  rule: dep.agent_rule_id,
  shop: dep.identities.shop.address,
  viewer: dep.identities.owner.address, // public key only: the source of read-only simulations
  repo: "https://github.com/Alan021011/veto-window",
};

swap("<title>", "<title>Live view · ");
swap("</style>", `  .tool, .roles { display: none !important; }
  .live { background: var(--paper); border: 1px solid var(--rule); border-radius: 12px; padding: 10px 14px; margin: 0 0 18px; font-size: 14px; color: var(--ink-2); }
  .live b { color: var(--ink); }
</style>`);
swap('<section class="state"', `<p class="live"><b>Read-only live view</b> of the Veto Window demo account on Stellar testnet, read in your browser from the public RPC. No keys here and no buttons that move money: to pay, propose, veto or freeze, run <code>npm run panel</code> from the <a href="${CONFIG.repo}">repo</a>.</p>
  <section class="state"`);
swap(' <a href="/api/history.csv" download="veto-window-history.csv">Download CSV</a>', "");
swap('role = localStorage.getItem("vw-role") || "guardian"', 'role = "viewer"');
swap('  localStorage.setItem("vw-role", r);\n', "");
swap("const ROLE_NOTE = {", `const ROLE_NOTE = {
  viewer: "You are watching. Payments on hold count down here; a guardian can veto them until the timer ends.",`);
swap('S = await (await fetch("/api/state")).json();', "S = await liveSnapshot();");
swap("<script>", `<script src="https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@17.5.0/dist/stellar-sdk.min.js"></script>
<script>
// ---------- read-only data, straight from the public RPC ----------
const LIVE = ${JSON.stringify(CONFIG, null, 2)};
const SDK = window.StellarSdk;
const rpcServer = new SDK.rpc.Server(LIVE.rpc);
const A = (a) => SDK.nativeToScVal(a, { type: "address" });
const U32 = (n) => SDK.xdr.ScVal.scvU32(n);
const plain = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
async function liveView(contract, method, args) {
  const tx = new SDK.TransactionBuilder(new SDK.Account(LIVE.viewer, "0"), { fee: "100", networkPassphrase: SDK.Networks.TESTNET })
    .addOperation(new SDK.Contract(contract).call(method, ...args)).setTimeout(30).build();
  const sim = await rpcServer.simulateTransaction(tx);
  if (SDK.rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return SDK.scValToNative(sim.result.retval);
}
const liveFeed = [], liveSeen = new Set();
let liveCursor = null;
async function liveEvents(latest) {
  const C = LIVE.contracts;
  const filters = [{ type: "contract", contractIds: [C.veto_window_policy] }];
  if (liveCursor === null) liveCursor = Math.max(latest - 17280, 1);
  let page = await rpcServer.getEvents({ startLedger: liveCursor, filters, limit: 200 });
  for (let guard = 0; guard < 50; guard++) {
    for (const ev of page.events) {
      if (liveSeen.has(ev.id)) continue;
      liveSeen.add(ev.id);
      const account = ev.topic[1] ? SDK.scValToNative(ev.topic[1]) : null;
      if (account !== C.smart_account) continue;
      liveFeed.push({ id: ev.id, ledger: ev.ledger, at: ev.ledgerClosedAt, name: SDK.scValToNative(ev.topic[0]), data: plain(SDK.scValToNative(ev.value)), tx: ev.txHash });
    }
    const reached = Number(BigInt(String(page.cursor).split("-")[0]) >> 32n);
    if (page.events.length < 200 && reached >= latest - 1) break;
    page = await rpcServer.getEvents({ cursor: page.cursor, filters, limit: 200 });
  }
  liveFeed.sort((x, y) => y.ledger - x.ledger || (y.id > x.id ? 1 : -1));
  liveFeed.splice(1000);
  liveCursor = Math.max(liveCursor, latest - 1);
}
async function liveSnapshot() {
  const C = LIVE.contracts, R = LIVE.rule;
  const latest = (await rpcServer.getLatestLedger()).sequence;
  const [pending, config, balance, shopBalance, frozen] = await Promise.all([
    liveView(C.veto_window_policy, "get_pending", [A(C.smart_account), U32(R)]),
    liveView(C.veto_window_policy, "get_config", [A(C.smart_account), U32(R)]),
    liveView(C.token_native_xlm_sac, "balance", [A(C.smart_account)]),
    liveView(C.token_native_xlm_sac, "balance", [A(LIVE.shop)]),
    liveView(C.veto_window_policy, "is_frozen", [A(C.smart_account), U32(R)]),
    liveEvents(latest),
  ]);
  return plain({ ledger: latest, pending, config, balance, shopBalance, frozen, feed: liveFeed.slice(0, 200), contracts: C, explorer: LIVE.explorer, shop: LIVE.shop, rule: R });
}
</script>
<script>`);

writeFileSync(path.join(here, "..", "docs", "live.html"), s);
console.log("Wrote docs/live.html (read-only live view)");
