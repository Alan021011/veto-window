// The official x402 protocol, paid from the smart account with Veto Window on.
//
//   npm run x402
//
// A local seller charges per call with x402 v2 (scheme "exact" on Stellar,
// packages @x402/core and @x402/stellar). The agent signs an authorization for
// the smart account; the seller's facilitator submits it and pays the fee. The
// contracts decide, as with any other payment:
//   1. a cheap call is paid at once;
//   2. the same payment cannot be used for a second call;
//   3. an expensive call is refused until it was proposed, waited in public and
//      was not vetoed; then the same x402 flow goes through;
//   4. a vetoed one is never paid;
//   5. a seller who is not on the allowlist is refused.
// The facilitator is the official one plus one change: see x402-kit.mjs.
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  addr, errorCode, EXPLORER, fitMemo, i128, invoke, keypair, RPC_URL, signSmartAccountEntry, str, u32, u64, view, waitForLedger,
} from "./lib.mjs";
import { createBuyer, createSeller } from "./x402-kit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8"));
const C = state.contracts, RULE = state.agent_rule_id;
const on = [addr(C.smart_account), u32(RULE)];
const owner = keypair(state.identities.owner.name);
const agent = keypair(state.identities.agent.name);
const guardian = keypair(state.identities.guardian.name);
const asset = C.token_native_xlm_sac;
const XLM = (n) => n * 1e7;
const log = [];
const say = (line, extra = {}) => { console.log(`   ${line}`); log.push({ line, ...extra }); };

async function serve(products, payTo) {
  const seller = await createSeller({
    products, asset, payTo, rpcUrl: RPC_URL,
    facilitatorSecret: guardian.secret(), // any funded account: it only pays the fee
    policies: [C.veto_window_policy, C.spending_limit_policy, C.recipient_guard_policy],
  });
  const srv = createServer(async (req, res) => {
    try {
      const r = await seller.handle(new URL(req.url, "http://127.0.0.1").pathname, req.headers["payment-signature"]);
      res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
      res.end(JSON.stringify(r.body));
    } catch (e) {
      res.writeHead(500).end(JSON.stringify({ error: e.message }));
    }
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

const buyer = createBuyer({
  account: C.smart_account, asset, rpcUrl: RPC_URL, maxAmount: XLM(200),
  authorizeEntry: (entry, until) => signSmartAccountEntry(entry,
    { account: C.smart_account, verifier: C.ed25519_verifier, signer: agent, ruleIds: [RULE] }, until),
});

/** The x402 client only says the simulation failed. Ask the contracts why. */
async function refusalCode({ payTo, amount }) {
  try {
    await invoke(agent, asset, "transfer", [addr(C.smart_account), addr(payTo), i128(amount)], {
      smartAccount: { account: C.smart_account, verifier: C.ed25519_verifier, signer: agent, ruleIds: [RULE] }, dryRun: true });
    return null;
  } catch (e) {
    return errorCode(e);
  }
}

/** GET with x402. Returns { status, body, tx?, code? }. */
async function get(url) {
  const first = await fetch(url);
  if (first.status !== 402) return { status: first.status, body: await first.json() };
  const required = buyer.read((h) => first.headers.get(h));
  let headers;
  try {
    headers = await buyer.pay(required);
  } catch (e) {
    return { status: 402, required, code: await refusalCode(required.accepts[0]), error: e.message };
  }
  const res = await fetch(url, { headers });
  const body = await res.json();
  return { status: res.status, body, headers, tx: res.ok ? buyer.receipt((h) => res.headers.get(h)).transaction : undefined };
}

async function proposeFor({ accepts: [need], resource }) {
  const p = await invoke(agent, C.veto_window_policy, "propose",
    [...on, addr(need.payTo), i128(need.amount), str(fitMemo(resource.description))], { signers: [agent] });
  const open = (await view(owner, C.veto_window_policy, "get_pending", on)).find((x) => BigInt(x.id) === BigInt(p.result));
  say(`proposed #${p.result}: ${Number(need.amount) / 1e7} XLM "${resource.description}"`, { tx: p.hash });
  return { id: BigInt(p.result), unlock: open.unlock_ledger };
}
function expect(ok, what, got) {
  if (!ok) throw new Error(`${what}: got ${JSON.stringify(got, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 600)}`);
}

const api = await serve({
  "/weather": { price: XLM(2), what: "weather API, one call", data: { city: "La Paz", temp_c: 11 } },
  "/report": { price: XLM(25), what: "market report API, one call", data: { report: "sample data" } },
}, state.identities.shop.address);
const strangerApi = await serve({ "/data": { price: XLM(3), what: "new vendor API", data: {} } }, state.identities.guardian2.address);
try {
  console.log("1. A cheap call, paid with x402");
  const a = await get(api.base + "/weather");
  expect(a.status === 200 && a.tx, "cheap call", a);
  say(`200 ${JSON.stringify(a.body)}  ${EXPLORER}/tx/${a.tx}`, { tx: a.tx });

  console.log("2. The same payment again");
  const again = await fetch(api.base + "/weather", { headers: a.headers });
  const why = await again.json();
  expect(again.status === 402, "replay", why);
  say(`402 ${why.error}`);

  console.log("3. An expensive call");
  const b = await get(api.base + "/report");
  expect(b.status === 402 && b.code === 4106, "expensive call before proposing", b);
  say("refused by Veto Window (#4106): it has to be proposed first");
  const p1 = await proposeFor(b.required);
  await waitForLedger(p1.unlock + 1);
  console.log("");
  const c = await get(api.base + "/report");
  expect(c.status === 200 && c.tx, "expensive call after the wait", c);
  say(`200 ${JSON.stringify(c.body)}  ${EXPLORER}/tx/${c.tx}`, { tx: c.tx });

  console.log("4. The guardian vetoes the next one");
  const p2 = await proposeFor(b.required);
  const veto = await invoke(guardian, C.veto_window_policy, "cancel", [...on, addr(guardian.publicKey()), u64(p2.id)], { signers: [guardian] });
  const d = await get(api.base + "/report");
  expect(d.status === 402 && d.code === 4106, "vetoed call", d);
  say("vetoed, and the payment is refused (#4106)", { tx: veto.hash });

  console.log("5. A seller who is not on the allowlist");
  const f = await get(strangerApi.base + "/data");
  expect(f.status === 402 && f.code === 3245, "unknown seller", f);
  say("refused by OpenZeppelin's recipient guard (#3245)");

  writeFileSync(path.join(here, "last-x402.json"), JSON.stringify(log, null, 2));
  console.log("\nAll x402 scenarios behaved as expected. Wrote demo/last-x402.json");
} catch (e) {
  console.error("\nx402 demo failed:", e.message);
  process.exitCode = 1;
} finally {
  api.close();
  strangerApi.close();
}
