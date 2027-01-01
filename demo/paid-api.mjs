// An agent paying for APIs through its smart account, with Veto Window on.
//
//   npm run paid-api
//
// This is the "agent wallet with real limits" idea end to end: a small local
// API server charges per call with HTTP 402 Payment Required, in the style of
// x402 (this is NOT the official x402 protocol or facilitator: the client
// pays with an ordinary on-chain transfer and retries with the transaction
// hash, which the server checks on chain and accepts once).
//
// The agent has one helper, `fetchPaid(url)`. When a call answers 402 it pays
// through the smart account, so every OpenZeppelin policy and Veto Window
// apply: cheap calls are paid at once, an expensive one is proposed with the
// API's description as its reason and waits out the veto window, and a guardian
// bot vetoes any single API call above its per-call budget.
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { scValToNative } from "@stellar/stellar-sdk";
import {
  addr, errorCode, EXPLORER, fitMemo, i128, invoke, keypair, Refused, server, sleep, str, u32, u64, view, waitForLedger, XLM,
} from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8"));
const C = state.contracts;
const RULE = state.agent_rule_id;
const THRESHOLD = state.params.threshold;
const PORT = Number(process.env.VW_API_PORT ?? 8402);
const link = (h) => `${EXPLORER}/tx/${h}`;

// ---------------------------------------------------------------- the API
// Each endpoint has a price and the merchant address that must be paid.
const merchant = state.identities.shop.address; // on the allowlist
const unknownMerchant = state.identities.guardian2.address; // not on it
const ENDPOINTS = {
  "/weather": { price: 2, payTo: merchant, description: "weather API, one call", data: { city: "La Paz", temp_c: 11, sky: "clear" } },
  "/report": { price: 25, payTo: merchant, description: "market report API, one call", data: { xlm_usd_7d: "sample data", note: "paid report" } },
  "/premium": { price: 80, payTo: merchant, description: "premium data API, one call (overpriced)", data: { secret: "you should not see this" } },
  "/new-vendor": { price: 3, payTo: unknownMerchant, description: "new vendor API, one call", data: { hello: "world" } },
};

const usedTx = new Set(); // a payment buys exactly one call

/**
 * Checks on chain that `hash` is a successful transfer of >= price XLM to
 * `payTo`. It does not check who paid: a real API would also bind the payment
 * to the caller (for example with a nonce).
 */
async function verifyPayment(hash, { price, payTo }) {
  const tx = await server.getTransaction(hash);
  if (tx.status !== "SUCCESS") return `transaction ${hash} is ${tx.status}`;
  const events = await server.getEvents({
    startLedger: tx.ledger,
    filters: [{ type: "contract", contractIds: [C.token_native_xlm_sac], topics: [["*", "*", addr(payTo).toXDR("base64"), "*"]] }],
    limit: 200,
  });
  for (const ev of events.events) {
    if (ev.txHash !== hash) continue;
    const topic = ev.topic.map((t) => scValToNative(t));
    if (topic[0] !== "transfer" || topic[2] !== payTo) continue;
    const v = scValToNative(ev.value);
    const amount = typeof v === "bigint" ? v : BigInt(v.amount ?? 0);
    if (amount >= XLM(price)) return null;
  }
  return "no matching transfer in that transaction";
}

export function startApi() {
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const ep = ENDPOINTS[url.pathname];
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!ep) return reply(404, { error: "no such endpoint" });
    const requirements = {
      scheme: "stellar-transfer",
      network: "stellar:testnet",
      asset: C.token_native_xlm_sac,
      amount_xlm: ep.price,
      pay_to: ep.payTo,
      description: ep.description,
      how: "transfer amount_xlm of asset to pay_to, then retry with header X-Payment: <transaction hash>",
    };
    const hash = req.headers["x-payment"];
    if (!hash) return reply(402, { error: "payment required", accepts: [requirements] });
    if (usedTx.has(hash)) return reply(402, { error: "this payment was already used for a call", accepts: [requirements] });
    // Reserve it before the check, so two requests at once cannot share it.
    usedTx.add(hash);
    const problem = await verifyPayment(String(hash), ep).catch((e) => e.message);
    if (problem) usedTx.delete(hash);
    if (problem) return reply(402, { error: `payment not accepted: ${problem}`, accepts: [requirements] });
    reply(200, { paid_with: hash, data: ep.data });
  });
  return new Promise((resolve) => srv.listen(PORT, "127.0.0.1", () => resolve(srv)));
}

// -------------------------------------------------------------- the agent
const owner = keypair(state.identities.owner.name);
const agent = keypair(state.identities.agent.name);
const guardian = keypair(state.identities.guardian.name);
const agentAuth = { account: C.smart_account, verifier: C.ed25519_verifier, signer: agent, ruleIds: [RULE] };

const transfer = (to, xlm) => invoke(agent, C.token_native_xlm_sac, "transfer",
  [addr(C.smart_account), addr(to), i128(XLM(xlm))], { smartAccount: agentAuth });

/**
 * GET a paid URL. On 402, pay through the smart account (directly, or by
 * proposal + wait when the price is above the Veto Window threshold) and
 * retry once with the transaction hash.
 */
async function fetchPaid(url, say) {
  let res = await fetch(url);
  if (res.status !== 402) return { status: res.status, body: await res.json() };
  const need = (await res.json()).accepts[0];
  say(`402 Payment Required: ${need.amount_xlm} XLM to ${need.pay_to.slice(0, 5)}… for "${need.description}"`);

  if (need.amount_xlm > THRESHOLD) {
    const p = await invoke(agent, C.veto_window_policy, "propose",
      [addr(C.smart_account), u32(RULE), addr(need.pay_to), i128(XLM(need.amount_xlm)), str(fitMemo(`${need.description}: ${url}`))],
      { signers: [agent] });
    const id = BigInt(p.result);
    const pending = (await view(owner, C.veto_window_policy, "get_pending", [addr(C.smart_account), u32(RULE)]))
      .find((x) => BigInt(x.id) === id);
    say(`above ${THRESHOLD} XLM: proposed #${id} with the API's description as reason, waiting for the veto window  ${link(p.hash)}`);
    await guardianBot(say);
    await waitForLedger(pending.unlock_ledger);
    process.stdout.write("\n");
    const alive = (await view(owner, C.veto_window_policy, "get_pending", [addr(C.smart_account), u32(RULE)]))
      .some((x) => BigInt(x.id) === id);
    if (!alive) return { status: 402, body: { error: "the guardian vetoed this payment; the agent did not pay" } };
  }

  let paid;
  try {
    paid = await transfer(need.pay_to, need.amount_xlm);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    const code = errorCode(e);
    return { status: 402, body: { error: `the smart account refused the payment: #${code}${code === 3245 ? " (recipient not on the allowlist)" : ""}` } };
  }
  say(`paid ${need.amount_xlm} XLM  ${link(paid.hash)}`);
  res = await fetch(url, { headers: { "X-Payment": paid.hash } });
  return { status: res.status, body: await res.json(), tx: paid.hash };
}

// Guardian bot: veto any single API call above a per-call budget.
const API_CALL_BUDGET = Number(process.env.VW_API_BUDGET ?? 50);
async function guardianBot(say) {
  const pending = await view(owner, C.veto_window_policy, "get_pending", [addr(C.smart_account), u32(RULE)]);
  for (const p of pending) {
    const amount = Number(BigInt(p.amount)) / 1e7;
    if (amount <= API_CALL_BUDGET) {
      say(`guardian bot: #${p.id} ${amount} XLM is within the ${API_CALL_BUDGET} XLM per-call budget, lets it through`);
      continue;
    }
    const r = await invoke(guardian, C.veto_window_policy, "cancel",
      [addr(C.smart_account), u32(RULE), addr(guardian.publicKey()), u64(p.id)], { signers: [guardian] });
    say(`guardian bot: #${p.id} "${p.memo}" costs ${amount} XLM, above the ${API_CALL_BUDGET} XLM per-call budget: VETOED  ${link(r.hash)}`);
  }
}

// ------------------------------------------------------------------ run
async function main() {
  const api = await startApi();
  const base = `http://127.0.0.1:${PORT}`;
  const log = [];
  const step = async (label, pathName, expectOk) => {
    console.log(`\n${label}: GET ${pathName}`);
    const say = (l) => { console.log(`   ${l}`); log.push({ step: label, note: l }); };
    const r = await fetchPaid(base + pathName, say);
    console.log(`   -> ${r.status} ${JSON.stringify(r.body)}`);
    log.push({ step: label, status: r.status, body: r.body, tx: r.tx ?? null });
    if ((r.status === 200) !== expectOk) throw new Error(`${label}: expected ${expectOk ? "200" : "no data"}, got ${r.status}`);
    return r;
  };

  console.log(`Paid API on ${base}. The agent pays through smart account ${C.smart_account.slice(0, 5)}… (Veto Window threshold ${THRESHOLD} XLM)`);
  const w = await step("1. cheap call, paid at once", "/weather", true);

  console.log("\n2. replaying the same payment for a second call");
  const replay = await fetch(base + "/weather", { headers: { "X-Payment": w.tx } });
  console.log(`   -> ${replay.status} ${JSON.stringify(await replay.json())}`);
  if (replay.status !== 402) throw new Error("replay should be refused");
  log.push({ step: "2. replay", status: replay.status });

  await step("3. expensive call, waits out the veto window, then paid", "/report", true);
  await step("4. overpriced call, vetoed by the guardian bot", "/premium", false);
  await step("5. unknown vendor, refused by OpenZeppelin recipient_guard", "/new-vendor", false);

  api.close();
  writeFileSync(path.join(here, "last-paid-api.json"), JSON.stringify(log, null, 2));
  console.log("\nAll paid-API scenarios behaved as expected. Wrote demo/last-paid-api.json");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--server")) {
    startApi().then(() => console.log(`Paid API listening on http://127.0.0.1:${PORT} (${Object.keys(ENDPOINTS).join(", ")})`));
  } else {
    main().catch((e) => {
      console.error("\nPaid-API demo failed:", e.message ?? e);
      process.exit(1);
    });
  }
}
