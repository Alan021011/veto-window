// Builds two public pages out of the guardian console (panel.html):
//   docs/live.html  a read-only live view of the demo account;
//   docs/try.html   a console for a smart account the visitor creates in their
//                   own browser (see try-engine.js).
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
const read = (f) => readFileSync(path.join(here, f), "utf8").replace(/\r\n/g, "\n");
let s = read("panel.html");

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

// ---------- docs/try.html ----------
s = read("panel.html");
const TRY = {
  rpc: CONFIG.rpc,
  friendbot: "https://friendbot.stellar.org/",
  explorer: CONFIG.explorer,
  contracts: Object.fromEntries(Object.entries(dep.contracts).filter(([k]) => k !== "smart_account")),
  // OpenZeppelin's example smart account, already uploaded to testnet.
  accountWasm: "8fa54194826359ff5cba9b939ff20ab984cfd6e43b1f6cb0130263bc4b2ab215",
  params: dep.params,
  funding: 400,
};
swap("<title>Veto Window · guardian console</title>", "<title>Try it · Veto Window</title>");
swap("</style>", `  .start, .mine { background: var(--paper); border: 1px solid var(--rule); border-radius: 16px; padding: 26px 28px; margin: 0 0 20px; }
  .start h1 { font: 700 clamp(30px, 5vw, 44px)/1.05 "IBM Plex Sans Condensed", sans-serif; margin: 0 0 12px; max-width: 18em; }
  .start p { max-width: 42em; color: var(--ink-2); }
  .start .btn { font-size: 17px; padding: 0 22px; }
  .steps { list-style: none; padding: 0; margin: 20px 0 0; }
  .steps li { padding: 6px 0 6px 30px; position: relative; color: var(--ink-2); }
  .steps li::before { content: ""; position: absolute; left: 4px; top: 12px; width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--rule); box-sizing: border-box; }
  .steps li.doing { color: var(--ink); font-weight: 600; }
  .steps li.doing::before { border-color: var(--hold); border-right-color: transparent; animation: spin .8s linear infinite; }
  .steps li.done::before { background: var(--go); border-color: var(--go); }
  .fail { color: var(--veto); font-weight: 600; }
  .mine { padding: 16px 20px; font-size: 15px; color: var(--ink-2); }
  .mine b { color: var(--ink); }
  .mine ol { margin: 10px 0 0; padding-left: 20px; }
  .mine .row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
  body:not(.ready) .console, body.ready .start { display: none; }
  .build pre { background: var(--ink); color: #fff; border-radius: 12px; padding: 16px; overflow-x: auto; font-size: 13px; }
</style>`);
swap('<div class="wrap">', `<div class="wrap">
  <section class="start" id="start">
    <h1>Create a test wallet and try the veto yourself.</h1>
    <p>This creates your own smart account on Stellar testnet, with an AI agent's key, a guardian and a shop. You play all three: pay as the agent, veto as the guardian, unfreeze as the owner. Every click is a real testnet transaction.</p>
    <p>No sign-up, no extension, no real money. The test keys are made in this browser and stay in it. Never send real funds to these addresses.</p>
    <button class="btn go" id="create" type="button">Create my test wallet</button>
    <ol class="steps" id="steps" hidden aria-live="polite">
      <li>Getting free test XLM and creating the keys</li>
      <li>Deploying your smart account</li>
      <li>Adding the agent, with a daily limit, an allowlist and Veto Window</li>
    </ol>
    <p class="fail" id="createfail" role="alert"></p>
    <p><a href="./">Back to the website</a></p>
  </section>
  <div class="console">
  <div class="mine">
    <b>This smart account is yours, on Stellar testnet.</b> Its test keys live only in this browser. Try this first:
    <ol>
      <li>As the <b>Agent</b>, pick “Injected invoice, 90 XLM” and propose it. It goes on hold.</li>
      <li>Switch to <b>Guardian</b>, read the reason, and veto it before the timer ends.</li>
      <li>Back as the <b>Agent</b>, simulate a leaked key. Then unfreeze it as the <b>Owner</b>.</li>
    </ol>
    <div class="row"><button class="btn quiet" id="restart" type="button">Start over with a new wallet</button> <a href="./">Website</a> <a href="${CONFIG.repo}">Code</a></div>
  </div>`);
swap("</details>\n</div>", `</details>
  <details class="audit build">
    <summary>Add it to your own smart account <span>for builders</span></summary>
    <p>Veto Window is a policy for OpenZeppelin's Stellar smart accounts. Each account's data is kept apart, so on testnet you can use this deployed policy directly: <a href="${CONFIG.explorer}/contract/${dep.contracts.veto_window_policy}">${dep.contracts.veto_window_policy}</a>. Pass it when you add the agent's rule:</p>
    <pre>add_context_rule(
  CallContract(token), "agent", None, [agent_signer],
  { veto_window: {
      agent, guardians: [guardian],   // the agent proposes, any guardian vetoes
      threshold: 10_0000000,          // up to 10 XLM goes out at once
      delay_ledgers: 12,              // larger ones wait; use hours in production
      tiers: [], expiry_ledgers: 720 } })</pre>
    <p>The <a href="${CONFIG.repo}">repo</a> has the contract, the tests, the threat model and this page's code (<code>demo/try-engine.js</code>). Not audited: testnet only.</p>
  </details>
  </div>
</div>`);
swap(' <a href="/api/history.csv" download="veto-window-history.csv">Download CSV</a>', "");
swap('          <button data-preset="tier">Large transfer, 150 XLM</button>\n        </div>\n', `          <button data-preset="tier">Large transfer, 150 XLM</button>
        </div>
        <h2 style="margin-top:22px">Leaked key drill</h2>
        <p>A thief uses the agent's key to send 5 XLM to the shop, three times. The guardian then freezes the agent, and the next payment is refused. Takes about a minute.</p>
        <button class="btn" data-act="drill">Simulate a leaked key</button>
`);
swap('  if (b.dataset.act === "unfreeze") act(', `  if (b.dataset.act === "drill") act("/api/drill", {}, b, "15 XLM left before the freeze, then the next payment was refused (#4113). Now unfreeze it as the Owner");
  if (b.dataset.act === "unfreeze") act(`);
swap("XLM paid to the shop so far", "XLM the shop has");
swap('localStorage.getItem("vw-role") || "guardian"', 'localStorage.getItem("vw-role") || "agent"');
swap('const TOKEN = "__VW_TOKEN__";\n', "");
swap('S = await (await fetch("/api/state")).json();', "S = await tryState();");
swap('await (await fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-vw-token": TOKEN }, body: JSON.stringify(body) })).json()', "await tryCall(path, body)");
swap("<script>", `<script src="https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@17.5.0/dist/stellar-sdk.min.js" integrity="sha384-aNdKfB2RHoGc/Ywyjf+Uuen9CehQ/YPSLNiD8kYm1EyaTmGwXOwKeou7PYdo1rqm" crossorigin="anonymous"></script>
<script>
const { tryState, tryCall, createWallet, loadWallet, forgetWallet } = (() => {
const SDK = window.StellarSdk;
const CFG = ${JSON.stringify(TRY, null, 2)};
${read("try-engine.js")}
return { tryState, tryCall, createWallet, loadWallet, forgetWallet: () => localStorage.removeItem(TRY_STORE) };
})();
</script>
<script>`);
const end = s.lastIndexOf("</script>");
s = s.slice(0, end) + `
// ---------- create / start over ----------
if (loadWallet()) { document.body.classList.add("ready"); refresh(); }
$("create").addEventListener("click", async () => {
  const items = [...$("steps").children];
  $("create").disabled = true;
  $("createfail").textContent = "";
  $("steps").hidden = false;
  const step = (n) => items.forEach((li, i) => (li.className = i < n ? "done" : i === n ? "doing" : ""));
  try {
    await createWallet(step);
    setRole("agent");
    await refresh();
    document.body.classList.add("ready");
    scrollTo(0, 0);
  } catch (e) {
    console.error(e);
    items.forEach((li) => (li.className = ""));
    $("steps").hidden = true;
    $("createfail").textContent = "That did not work: " + e.message + ". Testnet may be busy: try again.";
    $("create").disabled = false;
  }
});
$("restart").addEventListener("click", () => {
  if (!confirm("Forget this test wallet and create a new one? Its test keys are deleted from this browser.")) return;
  forgetWallet();
  location.reload();
});
` + s.slice(end);
writeFileSync(path.join(here, "..", "docs", "try.html"), s);
console.log("Wrote docs/try.html (the visitor's own test wallet)");
