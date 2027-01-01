// Guardian panel: a local web page that watches the Veto Window policy live.
//
//   npm run panel      then open http://localhost:8787
//
// It reads demo/.state.json (written by `npm run setup`), polls the policy's
// events and pending proposals, and lets you act as the agent (pay, propose)
// or as the guardian (veto). Keys stay in the local `stellar keys` store and
// are only used by this server, which listens on 127.0.0.1 only.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { scValToNative } from "@stellar/stellar-sdk";
import {
  addr, errorCode, EXPLORER, i128, invoke, keypair, Refused, server, u32, u64, view, XLM,
} from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8787);
const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8"));
const C = state.contracts;
const RULE = state.agent_rule_id;
const owner = keypair(state.identities.owner.name);
const agent = keypair(state.identities.agent.name);
const guardian = keypair(state.identities.guardian.name);
const shop = state.identities.shop.address;
const agentAuth = { account: C.smart_account, verifier: C.ed25519_verifier, signer: agent, ruleIds: [RULE] };

const ERRORS = {
  3245: "Recipient not on the allowlist (OpenZeppelin recipient_guard)",
  3221: "Over the daily spending limit (OpenZeppelin spending_limit)",
  4106: "Above threshold and no matching proposal (Veto Window)",
  4107: "Proposal still inside its veto window (Veto Window)",
  4108: "Proposal expired (Veto Window)",
  4109: "Too many open proposals (Veto Window)",
  4110: "Proposal not found (Veto Window)",
  4111: "Amount is below the threshold: just pay it (Veto Window)",
  4112: "Not one of the guardians (Veto Window)",
};

// ---------- event watcher ----------

const feed = []; // newest first
let cursorLedger = null;

async function pollEvents() {
  try {
    const latest = (await server.getLatestLedger()).sequence;
    if (cursorLedger === null) cursorLedger = Math.max(latest - 500, 1);
    const res = await server.getEvents({
      startLedger: cursorLedger,
      filters: [{ type: "contract", contractIds: [C.veto_window_policy] }],
      limit: 100,
    });
    for (const ev of res.events) {
      const name = scValToNative(ev.topic[0]);
      const account = ev.topic[1] ? scValToNative(ev.topic[1]) : null;
      if (account !== C.smart_account) continue;
      if (feed.some((f) => f.id === ev.id)) continue;
      const data = toJson(scValToNative(ev.value));
      feed.unshift({ id: ev.id, ledger: ev.ledger, name, data, tx: ev.txHash });
      if (name === "proposed") {
        console.log(`[guardian] new proposal #${data.id}: ${xlm(data.amount)} XLM to ${data.to}, unlocks at ledger ${data.unlock_ledger}`);
      }
    }
    feed.splice(50);
    cursorLedger = latest;
  } catch (e) {
    console.error("[watcher]", e.message);
  }
}

// ---------- actions ----------

async function run(label, fn) {
  try {
    const r = await fn();
    return { ok: true, label, tx: r.hash, link: `${EXPLORER}/tx/${r.hash}`, result: toJson(r.result) };
  } catch (e) {
    if (!(e instanceof Refused)) return { ok: false, label, error: e.message };
    const code = errorCode(e);
    return { ok: false, label, refused: true, code, error: ERRORS[code] ?? e.message };
  }
}

const actions = {
  pay: ({ amount, to }) =>
    run(`Agent pays ${amount} XLM`, () =>
      invoke(agent, C.token_native_xlm_sac, "transfer",
        [addr(C.smart_account), addr(to === "stranger" ? guardian.publicKey() : shop), i128(XLM(amount))],
        { smartAccount: agentAuth })),
  propose: ({ amount }) =>
    run(`Agent proposes ${amount} XLM`, () =>
      invoke(agent, C.veto_window_policy, "propose",
        [addr(C.smart_account), u32(RULE), addr(shop), i128(XLM(amount))], { signers: [agent] })),
  cancel: ({ id }) =>
    run(`Guardian vetoes #${id}`, () =>
      invoke(guardian, C.veto_window_policy, "cancel",
        [addr(C.smart_account), u32(RULE), addr(guardian.publicKey()), u64(id)], { signers: [guardian] })),
  approve: ({ id }) =>
    run(`Owner fast-tracks #${id}`, () =>
      invoke(owner, C.veto_window_policy, "approve",
        [addr(C.smart_account), u32(RULE), u64(id)],
        { smartAccount: { account: C.smart_account, verifier: C.ed25519_verifier, signer: owner, ruleIds: [0] } })),
};

async function snapshot() {
  const [latest, pending, config, balance, shopBalance] = await Promise.all([
    server.getLatestLedger(),
    view(owner, C.veto_window_policy, "get_pending", [addr(C.smart_account), u32(RULE)]),
    view(owner, C.veto_window_policy, "get_config", [addr(C.smart_account), u32(RULE)]),
    view(owner, C.token_native_xlm_sac, "balance", [addr(C.smart_account)]),
    view(owner, C.token_native_xlm_sac, "balance", [addr(shop)]),
  ]);
  return toJson({ ledger: latest.sequence, pending, config, balance, shopBalance, feed, contracts: C, explorer: EXPLORER, shop, rule: RULE });
}

// ---------- http ----------

const html = () => readFileSync(path.join(here, "panel.html"), "utf8");

createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/") return send(res, 200, html(), "text/html");
    if (req.method === "GET" && req.url === "/api/state") return send(res, 200, JSON.stringify(await snapshot()));
    const m = /^\/api\/(pay|propose|cancel|approve)$/.exec(req.url);
    if (req.method === "POST" && m) {
      const body = JSON.parse((await readBody(req)) || "{}");
      const out = await actions[m[1]](body);
      await pollEvents();
      return send(res, 200, JSON.stringify(out));
    }
    send(res, 404, "not found", "text/plain");
  } catch (e) {
    send(res, 500, JSON.stringify({ ok: false, error: e.message }));
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Guardian panel: http://localhost:${PORT}  (smart account ${C.smart_account})`);
});

setInterval(pollEvents, 5000);
pollEvents();

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8` });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}
function toJson(v) {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
}
function xlm(stroops) {
  return Number(BigInt(stroops)) / 1e7;
}
