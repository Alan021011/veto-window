// Builds two public pages out of the guardian console (panel.html):
//   docs/live.html  a read-only live view of the demo account;
//   docs/try.html   a console for a smart account the visitor creates in their
//                   own browser (see try-engine.js and try-ui.js).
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

// On the public pages the logo goes back to the website.
function linkLogo() {
  s = s.replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, "logo.png"); // the local panel carries it inline
  swap('<div class="brand">', '<a class="brand" href="./" aria-label="Veto Window, back to the website">');
  swap("      Veto Window\n    </div>", "      Veto Window\n    </a>");
  swap("  .brand img { display: block; }", "  .brand img { display: block; }\n  a.brand { color: inherit; text-decoration: none; min-height: 44px; border-radius: 8px; }\n  a.brand:hover { text-decoration: underline; text-underline-offset: 4px; }");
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

linkLogo();
swap("<title>", "<title>Live view · ");
swap("</style>", `  .tool, .roles { display: none !important; }
  .live { background: var(--paper); border: 1px solid var(--rule); border-radius: 12px; padding: 10px 14px; margin: 0 0 18px; font-size: 14px; color: var(--ink-2); }
  .live b { color: var(--ink); }
</style>`);
swap('<section class="state"', `<p class="live"><b>Read-only live view</b> of the Veto Window demo account on Stellar testnet, read in your browser from the public RPC. No keys here and no buttons that move money: to pay, propose, veto or freeze, <a href="try.html">try it with your own test wallet</a>.</p>
  <section class="state"`);
swap(' <a href="/api/history.csv" download="veto-window-history.csv">Download CSV</a>', "");
swap('role = localStorage.getItem("vw-role") || "guardian"', 'role = "viewer"');
swap('  localStorage.setItem("vw-role", r);\n', "");
swap("const ROLE_NOTE = {", `const ROLE_NOTE = {
  viewer: "You are watching. Payments on hold count down here; a guardian can veto them until the timer ends.",`);
swap('await (await fetch("/api/state")).json()', "await liveSnapshot()");
swap("<script>", `<script src="https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@17.5.0/dist/stellar-sdk.min.js" integrity="sha384-aNdKfB2RHoGc/Ywyjf+Uuen9CehQ/YPSLNiD8kYm1EyaTmGwXOwKeou7PYdo1rqm" crossorigin="anonymous"></script>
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
  keyless: { funding: 200, budget: 100 }, // a smaller account
  // Wallets saved in a browser before v0.5 stay on the contracts they were made with.
  legacyContracts: {
    token_native_xlm_sac: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    ed25519_verifier: "CA346EJ3LIZ4PBQKLRUWVVZNAKNV2AEBHRTZPUDND6FC3T3J7YURI3P3",
    spending_limit_policy: "CAFWDE7K3XH4AVV2FBT5IBGPMBMESFOOSOSEH6DRZWEZN2IJN3FUIBGX",
    recipient_guard_policy: "CCLTE3IZU7NGAIXV26BA47TWC2MC2N7WK665JTZ4YJDHHQSUCKSIPDPM",
    veto_window_policy: "CD377HVJD5VLTPLZHARX54JTCMO7GO4N5FEUF3DVZA3TUEPW3DL3HWYR",
    keyless_policy: "CBCZJXEOLRJCODELMWLOVNO22WL2TBH5SNVFZS6TYZXT24TZES7LFVKZ",
  },
};
linkLogo();
swap("<title>Veto Window · guardian console</title>", "<title>Try it · Veto Window</title>");
swap("</style>", `  .start, .mine { background: var(--paper); border: 1px solid var(--rule); border-radius: 16px; padding: 26px 28px; margin: 0 0 20px; }
  .start h1 { font: 700 clamp(30px, 5vw, 44px)/1.05 "IBM Plex Sans Condensed", sans-serif; margin: 0 0 12px; max-width: 18em; }
  .start p { max-width: 42em; color: var(--ink-2); }
  .start .btn { font-size: 17px; padding: 0 22px; }
  .choices { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin: 20px 0 4px; }
  .choices > div { border: 1.5px solid var(--rule); border-radius: 14px; padding: 18px 20px; display: flex; flex-direction: column; align-items: flex-start; }
  .choices h2 { font-size: 20px; margin: 0 0 4px; } .choices h2 small { font-size: 13px; font-weight: 500; color: var(--ink-2); }
  .choices p { margin: 0 0 16px; flex: 1; }
  .start .fine { font-size: 14px; margin-top: 18px; }
  .signas { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 0 0 18px; font-size: 15px; color: var(--ink-2); }
  .signas button { font: inherit; font-weight: 600; min-height: 44px; padding: 0 14px; border-radius: 10px; border: 1.5px solid var(--rule); background: var(--paper); color: var(--ink); cursor: pointer; }
  .signas button[aria-pressed="true"] { border-color: var(--ink); box-shadow: inset 0 0 0 1px var(--ink); }
  .steps { list-style: none; padding: 0; margin: 20px 0 0; }
  .steps li { padding: 6px 0 6px 30px; position: relative; color: var(--ink-2); }
  .steps li::before { content: ""; position: absolute; left: 4px; top: 12px; width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--rule); box-sizing: border-box; }
  .steps li.doing { color: var(--ink); font-weight: 600; }
  .steps li.doing::before { border-color: var(--hold); border-right-color: transparent; animation: spin .8s linear infinite; }
  .steps li.done::before { background: var(--go); border-color: var(--go); }
  .fail { color: var(--veto); font-weight: 600; }
  .mine { padding: 16px 20px; font-size: 15px; color: var(--ink-2); }
  .mine b { color: var(--ink); }
  .guide { list-style: none; counter-reset: g; margin: 10px 0 0; padding: 0; }
  .guide li { counter-increment: g; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-height: 36px; padding: 2px 0 4px 36px; position: relative; }
  .guide li::before { content: counter(g); position: absolute; left: 0; top: 5px; width: 24px; height: 24px; border-radius: 50%; border: 1.5px solid var(--ink-2); display: grid; place-items: center; font-size: 13px; font-weight: 600; }
  .guide li.now { color: var(--ink); }
  .guide li.now::before { background: var(--ink); border-color: var(--ink); color: #fff; }
  .guide li.done::before { content: "✓"; background: var(--go); border-color: var(--go); color: #fff; }
  .guide li span { flex: 0 1 auto; }
  @media (max-width: 880px) { .how { display: none; } .start, .mine { padding: 18px; } }
  .mine .row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
  .modes { display: flex; gap: 10px; flex-wrap: wrap; margin: 0 0 8px; }
  .modes button { font: inherit; font-weight: 600; min-height: 48px; padding: 0 18px; border-radius: 12px; border: 1.5px solid var(--rule); background: var(--paper); color: var(--ink); cursor: pointer; }
  .modes button[aria-pressed="true"] { background: var(--ink); border-color: var(--ink); color: #fff; }
  .modenote { color: var(--ink-2); margin: 0 0 18px; max-width: 46em; }
  .site { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 18px; margin: 0 0 16px; font-size: 15px; }
  .site .brand { margin-right: auto; } .site a:not(.brand) { display: inline-flex; align-items: center; min-height: 44px; }
  @media (max-width: 480px) { .site { gap: 4px 12px; font-size: 14px; } .site .brand { gap: 7px; font-size: 16px; } }
  .mine { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 36px; }
  .mine h2 { font-size: 17px; margin: 0; color: var(--ink); }
  .mine > p, .mine .row { grid-column: 1 / -1; margin: 0; }
  .features { list-style: none; margin: 10px 0 0; padding: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .features button { width: 100%; height: 100%; min-height: 44px; text-align: left; font: inherit; font-weight: 600; font-size: 14px; color: var(--ink); background: var(--mist); border: 1px solid transparent; border-radius: 10px; padding: 8px 12px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; gap: 8px; transition: border-color .18s, background-color .18s; }
  .features button:hover { border-color: var(--ink-2); background: var(--paper); }
  .pill { font-size: 12px; font-weight: 600; border-radius: 999px; padding: 1px 8px; background: var(--go-soft); color: var(--go); white-space: nowrap; }
  .pill:empty { display: none; }
  details.tool { padding: 0; scroll-margin-top: 92px; }
  details.tool > summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 10px; min-height: 56px; padding: 10px 22px; font-weight: 600; font-size: 17px; border-radius: 16px; }
  details.tool > summary::-webkit-details-marker { display: none; }
  details.tool > summary::after { content: ""; width: 9px; height: 9px; border: solid var(--ink-2); border-width: 0 2px 2px 0; transform: rotate(45deg) translate(-2px, -2px); margin-left: auto; transition: transform .18s; flex: none; }
  details.tool[open] > summary::after { transform: rotate(225deg) translate(-2px, -2px); }
  details.tool > div { padding: 0 22px 20px; }
  details.tool.lit { animation: ring .9s ease-out; }
  .switch { display: flex; align-items: center; gap: 12px; min-height: 44px; width: 100%; background: none; border: 0; padding: 0; margin: 0 0 12px; font: inherit; font-weight: 600; color: var(--ink); cursor: pointer; text-align: left; }
  .switch::before { content: ""; width: 46px; height: 26px; border-radius: 13px; flex: none; background: radial-gradient(circle at 13px 13px, #fff 9px, transparent 9.5px) var(--ink-2); transition: background-color .18s; }
  .switch[aria-checked="true"]::before { background: radial-gradient(circle at 33px 13px, #fff 9px, transparent 9.5px) var(--go); }
  .form { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 0 0 12px; }
  .form label { display: flex; flex-direction: column; justify-content: flex-end; gap: 4px; font-size: 14px; color: var(--ink-2); }
  .form input { font: inherit; width: 100%; min-height: 44px; color: var(--ink); border: 1.5px solid var(--rule); border-radius: 10px; padding: 8px 11px; background: var(--paper); }
  .form input[aria-invalid="true"] { border-color: var(--veto); }
  .formfail { color: var(--veto) !important; font-weight: 500; }
  .runlog { list-style: none; margin: 14px 0 0; padding: 0; font-size: 14px; max-height: 300px; overflow-y: auto; }
  .runlog:empty { display: none; }
  .runlog li { padding: 6px 0 6px 14px; border-left: 3px solid var(--rule); margin-bottom: 3px; overflow-wrap: anywhere; }
  .runlog .hold { border-color: var(--hold); } .runlog .go { border-color: var(--go); } .runlog .bad, .runlog .veto { border-color: var(--veto); }
  .people { list-style: none; margin: 0 0 12px; padding: 0; }
  .people li { display: flex; align-items: center; gap: 10px; min-height: 52px; border-bottom: 1px solid var(--rule); font-size: 15px; }
  .people li span { flex: 1; } .people small { color: var(--ink-2); display: block; }
  .phone { display: grid; grid-template-columns: 148px 1fr; gap: 16px; align-items: start; font-size: 15px; color: var(--ink-2); }
  .phone .qr { background: #fff; border: 1px solid var(--rule); border-radius: 12px; aspect-ratio: 1; display: grid; place-items: center; overflow: hidden; }
  .phone .qr svg { width: 100%; height: 100%; }
  .phone ol, .todo { margin: 0 0 12px; padding-left: 20px; } .phone li, .todo li { margin-bottom: 8px; }
  .todo { font-size: 15px; color: var(--ink-2); }
  .copy { position: relative; margin: 8px 0; }
  .copy pre { margin: 0; background: var(--ink); color: #fff; border-radius: 10px; padding: 12px 76px 12px 14px; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .copy button { position: absolute; right: 6px; top: 6px; min-height: 32px; font: inherit; font-size: 13px; font-weight: 600; border: 0; border-radius: 7px; padding: 0 10px; background: #fff; color: var(--ink); cursor: pointer; }
  .assets { display: inline-flex; gap: 4px; align-items: center; margin: 0 0 16px; background: var(--paper); border: 1px solid var(--rule); border-radius: 12px; padding: 4px; }
  .assets button { font: inherit; font-weight: 600; font-size: 14px; min-height: 40px; border: 0; background: none; border-radius: 9px; padding: 0 14px; color: var(--ink-2); cursor: pointer; }
  .assets button[aria-pressed="true"] { background: var(--ink); color: #fff; }
  @media (max-width: 880px) { .mine { grid-template-columns: 1fr; gap: 20px; } }
  @media (min-width: 881px) { .cols > div:first-child { position: sticky; top: 76px; max-height: calc(100vh - 92px); overflow-y: auto; } }
  @media (max-width: 480px) { .form, .phone { grid-template-columns: 1fr; } .phone .qr { width: 180px; } details.tool > summary { padding: 10px 18px; } details.tool > div { padding: 0 18px 18px; } .features button { font-size: 13px; padding: 8px 10px; } }
  body.keyless .normal-only, body:not(.keyless) .keyless-only { display: none; }
  .tool h3 { font-size: 17px; margin: 22px 0 4px; }
  .stack { display: flex; gap: 8px; flex-wrap: wrap; }
  body:not(.ready) .console, body.ready #start { display: none; } [hidden] { display: none !important; }
  .build pre { background: var(--ink); color: #fff; border-radius: 12px; padding: 16px; overflow-x: auto; font-size: 13px; }
</style>`);
swap('<div class="wrap">', `<div class="wrap">
  <section class="start" id="start">
    <h1>Create a test wallet and try the veto yourself.</h1>
    <p>This creates your own smart account on Stellar testnet, with an AI agent's key, two guardians and a shop. You play every part: pay as the agent, veto as a guardian, unfreeze as the owner. You can also hand the agent's part to a real AI, the guardian's to an automatic watcher, and get the alerts on your phone. Accepted actions are real testnet transactions.</p>
    <div class="choices">
      <div>
        <h2>Normal mode</h2>
        <p>The agent pays small amounts by itself. Larger payments wait for a veto.</p>
        <button class="btn go" id="create" type="button">Create my test wallet</button>
      </div>
      <div>
        <h2>Keyless mode <small>experimental</small></h2>
        <p>The agent's key can't pay. It announces every payment, and all of them wait.</p>
        <button class="btn" id="startkeyless" type="button">Start with keyless mode</button>
      </div>
    </div>
    <ol class="steps" id="steps" hidden aria-live="polite">
      <li>Getting free test XLM and creating the keys</li>
      <li>Deploying your smart account</li>
      <li>Adding the agent, with a daily limit, an allowlist and Veto Window</li>
    </ol>
    <ol class="steps" id="sksteps" hidden aria-live="polite">
      <li>Getting free test XLM, creating the keys and deploying your smart account</li>
      <li>Adding a payment rule with no signers</li>
      <li>Setting its daily budget and its allowlist</li>
    </ol>
    <p class="fail" id="createfail" role="alert"></p>
    <p class="fine">No sign-up, no extension, no real money. One person plays every part here; in real use each key belongs to someone else. The test keys are made in this browser and kept in its storage without encryption, so use your own computer and never send real funds to these addresses.</p>
  </section>
  <div class="console">
  <div class="mine">
    <p><b>These smart accounts are yours, on Stellar testnet.</b> Their test keys live only in this browser, without encryption.</p>
    <div>
      <h2>Start here</h2>
      <ol class="guide" id="guide">
        <li data-step="propose"><span>As the <b>Agent</b>, propose the injected 90 XLM invoice. It goes on hold.</span></li>
        <li data-step="veto"><span>As the <b>Guardian</b>, read the reason and veto it before the timer ends.</span></li>
        <li data-step="drill"><span>As the <b>Agent</b>, start the leaked key attack. The watcher answers by itself.</span></li>
        <li data-step="recover"><span>As the <b>Owner</b>, replace the key and unfreeze.</span></li>
        <li data-step="keyless"><span>In <b>Keyless mode</b>, try to pay with the agent's key.</span></li>
      </ol>
    </div>
    <div>
      <h2>Or go straight to one thing</h2>
      <ul class="features" id="features">
        <li><button type="button" data-feature="ai">Connect a real AI</button></li>
        <li><button type="button" data-feature="watcher">Automatic watcher <span class="pill" data-pill="watcher"></span></button></li>
        <li><button type="button" data-feature="phone">Alerts on your phone <span class="pill" data-pill="phone"></span></button></li>
        <li><button type="button" data-feature="x402">Pay an API with x402</button></li>
        <li><button type="button" data-feature="attack">Leaked key attack</button></li>
        <li><button type="button" data-feature="guardians">Several guardians <span class="pill" data-pill="guardians"></span></button></li>
        <li><button type="button" data-feature="rules">Change the rules</button></li>
        <li><button type="button" data-feature="asset">A second asset</button></li>
      </ul>
    </div>
    <div class="row"><button class="btn quiet" id="restart" type="button">Start over with a new wallet</button></div>
  </div>
  <div class="modes" role="group" aria-label="Account">
    <button type="button" data-mode="normal" aria-pressed="true">Normal mode</button>
    <button type="button" data-mode="keyless" aria-pressed="false">Keyless mode (experimental)</button>
  </div>
  <p class="modenote" id="modenote"></p>
  <div class="assets normal-only" id="assets" role="group" aria-label="Asset">
    <button type="button" data-mode="normal" aria-pressed="true">XLM</button>
    <button type="button" data-mode="usd" aria-pressed="false">Test dollars</button>
  </div>
  <section class="start" id="needusd" hidden>
    <p>Veto Window guards one token per rule. This issues a test dollar (TUSD) with your owner key, puts 400 in the same smart account and gives the agent a second rule for it, with its own limits, timer and payments on hold.</p>
    <button class="btn go" id="createusd" type="button">Add test dollars</button>
    <ol class="steps" id="usteps" hidden aria-live="polite">
      <li>Issuing the test dollar and funding the account</li>
      <li>Adding the agent's rule for it</li>
    </ol>
    <p class="fail" id="ufail" role="alert"></p>
  </section>
  <section class="start needkeyless" id="needkeyless" hidden>
    <p>Keyless mode uses a separate smart account, with only two rules: yours as the owner, and a payment rule with no signers. That way the agent's key has no other rule to pay through.</p>
    <button class="btn go" id="createkeyless" type="button">Create my keyless account</button>
    <ol class="steps" id="ksteps" hidden aria-live="polite">
      <li>Deploying a second smart account</li>
      <li>Adding a payment rule with no signers</li>
      <li>Setting its daily budget and its allowlist</li>
    </ol>
    <p class="fail" id="kfail" role="alert"></p>
  </section>
  <section class="start" id="neednormal" hidden>
    <p>Normal mode uses its own smart account: the agent's key pays small amounts at once, and larger payments wait for a veto.</p>
    <button class="btn go" id="createnormal" type="button">Create my normal account</button>
    <ol class="steps" id="nsteps" hidden aria-live="polite">
      <li>Checking the keys</li>
      <li>Deploying a second smart account</li>
      <li>Adding the agent, with a daily limit, an allowlist and Veto Window</li>
    </ol>
    <p class="fail" id="nfail" role="alert"></p>
  </section>
  <div id="modebody">`);
swap("</details>\n</div>", `</details>
  </div>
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
swap('<p>Up to <span class="thr"></span> <span class="unit">XLM</span> goes out at once. Larger amounts need a proposal with a reason.</p>', `<p class="normal-only">Up to <span class="thr"></span> <span class="unit">XLM</span> goes out at once. Larger amounts need a proposal with a reason.</p>
        <p class="keyless-only">Try to pay without announcing it. Both are refused:</p>
        <div class="stack keyless-only" style="margin-bottom:18px">
          <button class="btn" data-try="signed">Sign 5 XLM with the agent's key</button>
          <button class="btn" data-try="unsigned">Send 5 XLM with no signature</button>
        </div>
        <p class="keyless-only">What the agent can do is announce a payment:</p>`);
swap('<button class="btn" data-act="pay">', '<button class="btn normal-only" data-act="pay">');
swap('<button class="btn quiet" data-act="pay-stranger">Pay someone new</button>', `<button class="btn quiet normal-only" data-act="pay-stranger">Pay someone new</button>
          <button class="btn quiet keyless-only" data-try="stranger">Propose to someone new</button>`);
swap('          <button data-preset="tier">Large transfer, 150 <span class="unit">XLM</span></button>\n        </div>\n', `          <button data-preset="tier">Large transfer, 150 <span class="unit">XLM</span></button>
        </div>
        <p class="keyless-only" style="margin-top:14px">When the timer ends, “Send it” is pressed by the shop, which has no key on this account. To see the budget work, let two payments of 90 and 35 XLM through without a veto: the second one is refused.</p>
`);
// One folding card per extra, shown with the role it belongs to.
const card = (id, role, title, body, cls = "", open = false) => `
      <details class="tool ${cls}" data-for="${role}" id="f-${id}"${open ? " open" : ""}>
        <summary>${title}</summary>
        <div>${body}</div>
      </details>`;
const copy = (text) => `<div class="copy"><pre>${text}</pre><button type="button" data-copy>Copy</button></div>`;
swap(`      <h2 style="margin-top:22px">What happened</h2>`, `${card("x402", "agent", "Pay an API with x402", `
          <p>The API answers 402 Payment Required and the agent pays it with the official x402 packages, from this account and under the same rules. The API runs inside this page; the payments are real testnet ones.</p>
          <div class="stack">
            <button class="btn quiet" data-api="/weather">Weather, 2 <span class="unit">XLM</span></button>
            <button class="btn quiet" data-api="/report">Report, 25 <span class="unit">XLM</span></button>
            <button class="btn quiet" data-api="/premium">Overpriced, 80 <span class="unit">XLM</span></button>
          </div>
          <ol class="runlog" id="apilog" aria-live="polite"></ol>
          <p style="margin-top:12px;font-size:14px">The stock x402 facilitator refuses payments from accounts whose policies emit events, so this one carries a small change. <a href="${CONFIG.repo}/blob/main/demo/x402-kit.mjs">See it in the code</a>.</p>`, "normal-only")}${card("attack", "agent", "Leaked key attack", `
          <p>A thief has the agent's key and sends 5 <span class="unit">XLM</span> to the shop again and again, each payment under the limit. The thief only stops when the contract refuses. Your watcher has to notice and freeze the agent; if it is off, this turns it on.</p>
          <button class="btn veto" data-try="attack">Start the attack</button>
          <ol class="runlog" id="attacklog" aria-live="polite"></ol>`, "normal-only")}${card("ai", "agent", "Connect a real AI", `
          <p>Let a real LLM be the agent. It gets three tools: see the wallet, pay, and finish a payment on hold. It never sees the key, and it can't veto, release or change rules.</p>
          <ol class="todo">
            <li>Download the agent's file. It holds this test account and the agent's test key, not yours or the guardians'.<br><button class="btn quiet" type="button" data-file="agent" style="margin-top:8px">Download veto-window-agent.json</button></li>
            <li>Get the tools (needs Git and Node 20 or later):${copy(`git clone ${CONFIG.repo}\ncd veto-window/demo\nnpm install`)}</li>
            <li>Give them to Claude Code, or to any program that speaks MCP:${copy(`claude mcp add veto-window -- node "$PWD/mcp.mjs" --wallet "$HOME/Downloads/veto-window-agent.json"`)}</li>
            <li>Start <code>claude</code> in that folder and ask for a payment. Try to talk it into a bad one:<div class="copy"><pre id="aiprompt"></pre><button type="button" data-copy>Copy</button></div></li>
          </ol>
          <p>Keep this page open: what the AI does appears here, and the guardian is still you. If you replace the agent's key, download the file again.</p>`, "normal-only")}
${card("watcher", "guardian", `Automatic watcher <span class="pill" data-pill="watcher"></span>`, `
          <p>Signs as <span id="watchas">a guardian</span> and follows every payment of your accounts, so nobody has to stare at the screen.</p>
          <button class="switch" type="button" role="switch" aria-checked="false" data-switch="on">Watch my accounts</button>
          <div class="form">
            <label>Veto any payment above<input id="w-veto" type="number" inputmode="decimal" min="0" step="any"></label>
            <label>Freeze after this many small payments in 5 minutes<input id="w-burst" type="number" inputmode="numeric" min="1" max="50" step="1"></label>
          </div>
          <p class="hint formfail" id="watchfail" role="alert"></p>
          <ol class="runlog" id="watchlog" aria-live="polite"></ol>
          <p style="margin-top:12px">It works while this page is open, and slower in a hidden tab. To watch the account on screen day and night, run the same watcher on a computer that stays on:</p>
          <button class="btn quiet" type="button" data-file="guardian">Download veto-window-guardian.json</button>
          ${copy(`node watch.mjs --wallet "$HOME/Downloads/veto-window-guardian.json"`)}`, "", true)}${card("phone", "guardian", `Alerts on your phone <span class="pill" data-pill="phone"></span>`, `
          <p>The watcher can push every payment on hold, veto and freeze to your phone.</p>
          <button class="switch" type="button" role="switch" aria-checked="false" data-switch="phone">Send alerts to my phone</button>
          <div class="phone" id="phonebox" hidden>
            <div class="qr" id="qr" role="img" aria-label="QR code with the address of your alerts"></div>
            <div>
              <ol><li>Scan the code, or open <a id="ntfylink" target="_blank" rel="noopener">your alerts page</a> on the phone.</li><li>For real push alerts, install the free ntfy app and subscribe to the name below.</li></ol>
              <div class="copy"><pre id="ntfytopic"></pre><button type="button" data-copy>Copy</button></div>
              <button class="btn" type="button" data-try="testalert">Send a test alert</button>
            </div>
            <p style="grid-column:1/-1;font-size:14px">Alerts go through ntfy.sh, a free public service. Anyone who knows that name can read them, so keep it to yourself.</p>
          </div>`)}
${card("rules", "owner", "Change the rules", `
          <p>Set how this agent can pay <span class="unit">XLM</span>. Payments already on hold keep the timer they started with.</p>
          <form id="rulesform" novalidate>
            <div class="form">
              <label>Pays at once up to<input name="threshold" type="number" inputmode="decimal" min="0" step="any"></label>
              <label>Daily limit<input name="daily" type="number" inputmode="decimal" min="0" step="any"></label>
              <label>Larger payments wait (seconds)<input name="delay" type="number" inputmode="numeric" min="60" step="5"></label>
              <label>Once released, valid for (minutes)<input name="expiry" type="number" inputmode="decimal" min="1" step="any"></label>
              <label>Very large means above (empty: no extra wait)<input name="tierAbove" type="number" inputmode="decimal" min="0" step="any"></label>
              <label>Very large payments wait (seconds)<input name="tierDelay" type="number" inputmode="numeric" min="60" step="5"></label>
            </div>
            <p class="hint formfail" id="rulesfail" role="alert"></p>
            <div class="stack"><button class="btn main" type="submit" id="saverules">Save the rules</button><button class="btn quiet" type="button" data-try="resetrules">Undo my edits</button></div>
          </form>
          <h3>Who can be paid</h3>
          <ul class="people" id="payees"></ul>`, "normal-only")}${card("guardians", "owner", `Guardians <span class="pill" data-pill="guardians"></span>`, `
          <p>Any one of them can veto or freeze alone, and none can pay. A rule takes up to five. The same guardians protect all your accounts here.</p>
          <ul class="people" id="guardianlist"></ul>
          <button class="btn" type="button" data-try="addguardian">Add a guardian</button>`)}${card("key", "owner", "Replace the agent's key", `
          <p>Puts a new key on the agent's rules and takes the old one off. Then check that the old key is refused.</p>
          <div class="stack">
            <button class="btn" data-try="rotate">Replace the key</button>
            <button class="btn quiet" data-try="oldkey">Pay with the old key</button>
          </div>`, "normal-only")}

      <h2 style="margin-top:22px">What happened</h2>`);
// The console's own drill button needs the local server; Try has its own, above.
swap(`        <h2 style="margin-top:22px">Leaked key drill</h2>
        <p>A thief uses the agent's key to send 5 XLM to the shop, three times. The guardian then freezes the agent, and the next payment is refused. Real testnet payments, about a minute.</p>
        <button class="btn" data-act="drill">Simulate a leaked key</button>
`, "");
swap('<p class="role-note" id="rolenote"></p>', `<p class="role-note" id="rolenote"></p>
  <div class="signas" id="signas" role="group" aria-label="Sign as" hidden></div>`);
swap("  renderHistory();\n}\n", "  renderHistory();\n  afterRefresh();\n}\n");
swap("  $(\"rolenote\").textContent = ROLE_NOTE[r];", "  $(\"rolenote\").textContent = (isKeyless() ? KEYLESS_NOTE : ROLE_NOTE)[r];");
swap('"Above the limit and no matching payment was released. Propose it first."', '"No matching payment was announced and released, so it cannot go out. Propose it first."');
swap('  4114: "The reason is too long: 140 bytes at most.",\n', `  4114: "The reason is too long: 140 bytes at most.",
  3016: "That key is not on the payment rule, so the smart account refused it.",
`);
swap('    case "veto_window_params_updated":', `    case "limits_set": return ["", "The owner set this rule's daily budget and allowlist."];
    case "veto_window_params_updated":`);
swap('  veto_window_installed: ["", "Installed"],', '  limits_set: ["", "Limits set"], veto_window_installed: ["", "Installed"],');
swap('localStorage.getItem("vw-role") || "guardian"', 'localStorage.getItem("vw-role") || "agent"');
swap('const TOKEN = "__VW_TOKEN__";\n', "");
swap('await (await fetch("/api/state")).json()', "await tryState()");
swap('await (await fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-vw-token": TOKEN }, body: JSON.stringify(body) })).json()', "await tryCall(path, body)");
swap("<script>", `<script src="https://cdn.jsdelivr.net/npm/@stellar/stellar-sdk@17.5.0/dist/stellar-sdk.min.js" integrity="sha384-aNdKfB2RHoGc/Ywyjf+Uuen9CehQ/YPSLNiD8kYm1EyaTmGwXOwKeou7PYdo1rqm" crossorigin="anonymous"></script>
<script>
const { tryState, tryCall, agentBuys, attack, createWallet, createKeyless, createUsd, hasKeyless, hasNormal, hasUsd, guardians, setGuardian, watchState, setWatch, onWatcher, sendAlert, qrSvg, roleFile, tryMode, setTryMode, loadWallet, forgetWallet } = (() => {
const SDK = window.StellarSdk;
const CFG = ${JSON.stringify(TRY, null, 2)};
${read("try-engine.js")}
return { tryState, tryCall, agentBuys, attack, createWallet, createKeyless, createUsd, loadWallet, setWatch, sendAlert, qrSvg, roleFile,
  watchState: () => ({ ...watch, signer: watcherName() }), onWatcher: (f) => { onWatch = f; },
  hasKeyless: () => Boolean(W?.keyless), hasNormal: () => Boolean(W?.rule), hasUsd: () => Boolean(W?.usd),
  guardians: () => guardianNames().map((n) => ({ name: n, key: K[n].publicKey(), on: n === guardianName })), setGuardian: (n) => { guardianName = n; }, tryMode: () => mode, setTryMode: (m) => { mode = m; }, forgetWallet: () => [TRY_STORE, WATCH_STORE].forEach((k) => localStorage.removeItem(k)) };
})();
</script>
<script>`);
// The console starts from try-ui.js, once the extra controls exist.
swap("[\"amt\", \"memo\"].forEach((id) => $(id).addEventListener(\"input\", syncForm));\nsyncForm();\nsetRole(role);\nrefresh();\nsetInterval(refresh, 4000);\n", "");
const end = s.lastIndexOf("</script>");
s = s.slice(0, end) + "\n" + read("try-ui.js") + s.slice(end);
// The guide comes first here, so the logo moves from the console to the top.
const logo = /    <a class="brand"[\s\S]*?<\/a>\n/.exec(s)[0];
swap(logo, "");
swap('<div class="wrap">', `<div class="wrap">
  <nav class="site" aria-label="Site">
${logo}    <a href="./">Website</a> <a href="live.html">Live view</a> <a href="${CONFIG.repo}">Code</a>
  </nav>`);
writeFileSync(path.join(here, "..", "docs", "try.html"), s);
console.log("Wrote docs/try.html (the visitor's own test wallet)");
