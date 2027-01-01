// Guardian panel: a local web page that watches the Veto Window policy live.
//
//   npm run panel      then open http://localhost:8787
//
// It reads demo/.state.json (written by `npm run setup`), polls the policy's
// events and pending proposals, and lets you act as the agent (pay, propose)
// or as the guardian (veto). Keys stay in the local `stellar keys` store and
// are only used by this server, which listens on 127.0.0.1 only.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { scValToNative } from "@stellar/stellar-sdk";
import {
  addr, errorCode, EXPLORER, i128, invoke, keypair, Refused, server, str, u32, u64, view, XLM,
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
  4113: "Frozen by a guardian's emergency stop (Veto Window)",
  4114: "Reason too long: 140 bytes at most (Veto Window)",
  4115: "Keyless rule without its own limits (Veto Window)",
  4116: "Recipient not on the rule's own allowlist (Veto Window)",
  4117: "Over the rule's own budget (Veto Window)",
};

// ---------- event watcher ----------

const feed = []; // every Veto Window event of this account, newest first (the audit history)
const seenEvents = new Set();
let cursorLedger = null;
// How far back the audit history starts (RPC nodes keep about 7 days).
const HISTORY_LEDGERS = Number(process.env.VW_HISTORY_LEDGERS ?? 17280);

async function pollEvents() {
  try {
    const latest = (await server.getLatestLedger()).sequence;
    if (cursorLedger === null) cursorLedger = Math.max(latest - HISTORY_LEDGERS, 1);
    let page = await server.getEvents({
      startLedger: cursorLedger,
      filters: [{ type: "contract", contractIds: [C.veto_window_policy] }],
      limit: 200,
    });
    for (let guard = 0; guard < 50; guard++) {
      for (const ev of page.events) {
        if (seenEvents.has(ev.id)) continue;
        seenEvents.add(ev.id);
        const name = scValToNative(ev.topic[0]);
        const account = ev.topic[1] ? scValToNative(ev.topic[1]) : null;
        if (account !== C.smart_account) continue;
        const data = toJson(scValToNative(ev.value));
        feed.unshift({ id: ev.id, ledger: ev.ledger, at: ev.ledgerClosedAt, name, data, tx: ev.txHash });
        if (name === "proposed") {
          console.log(`[guardian] new proposal #${data.id}: ${xlm(data.amount)} XLM to ${data.to} ("${data.memo}"), unlocks at ledger ${data.unlock_ledger}`);
        }
      }
      // The RPC scans a limited ledger range per call: keep following the
      // cursor until it reaches the latest ledger, even through empty pages.
      const reached = Number(BigInt(String(page.cursor).split("-")[0]) >> 32n);
      if (page.events.length < 200 && reached >= latest - 1) break;
      page = await server.getEvents({
        cursor: page.cursor,
        filters: [{ type: "contract", contractIds: [C.veto_window_policy] }],
        limit: 200,
      });
    }
    feed.sort((x, y) => y.ledger - x.ledger || (y.id > x.id ? 1 : -1));
    feed.splice(1000);
    cursorLedger = Math.max(cursorLedger, latest - 1);
  } catch (e) {
    console.error("[watcher]", e.message);
  }
}

/** The audit history as CSV: one row per on-chain event, with its transaction. */
function historyCsv() {
  const q = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const rows = [["ledger", "closed_at", "event", "proposal_id", "amount_xlm", "to", "memo", "guardian", "tx"]];
  for (const f of [...feed].reverse()) {
    const d = f.data ?? {};
    rows.push([f.ledger, f.at, f.name, d.id, d.amount !== undefined ? xlm(d.amount) : "", d.to, d.memo, d.guardian, f.tx]);
  }
  return rows.map((r) => r.map(q).join(",")).join("\n") + "\n";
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
  propose: ({ amount, memo }) =>
    run(`Agent proposes ${amount} XLM`, () =>
      invoke(agent, C.veto_window_policy, "propose",
        [addr(C.smart_account), u32(RULE), addr(shop), i128(XLM(amount)), str(String(memo ?? "").slice(0, 140))], { signers: [agent] })),
  cancel: ({ id }) =>
    run(`Guardian vetoes #${id}`, () =>
      invoke(guardian, C.veto_window_policy, "cancel",
        [addr(C.smart_account), u32(RULE), addr(guardian.publicKey()), u64(id)], { signers: [guardian] })),
  stop: () =>
    run("Guardian emergency stop", () =>
      invoke(guardian, C.veto_window_policy, "emergency_stop",
        [addr(C.smart_account), u32(RULE), addr(guardian.publicKey())], { signers: [guardian] })),
  // Leaked-key drill: real testnet transactions. The "thief" uses the agent's
  // key to drain the allowed shop in small payments; after the third, the
  // guardian freezes the rule (what `npm run watch` does by itself); one more
  // payment shows the key is now useless. `npm run attack` also rotates it.
  drill: async () => {
    for (let i = 1; i <= 3; i++) {
      const paid = await actions.pay({ amount: 5 });
      if (!paid.ok) return { ...paid, label: `Drill, small payment ${i}` };
    }
    const stopped = await actions.stop();
    if (!stopped.ok) return stopped;
    const after = await actions.pay({ amount: 5 });
    if (after.code !== 4113) return { ok: false, label: "Drill", error: "expected the payment after the freeze to be refused with #4113" };
    return { ...stopped, label: "Leaked-key drill" };
  },
  unfreeze: () =>
    run("Owner unfreezes", () =>
      invoke(owner, C.veto_window_policy, "unfreeze", [addr(C.smart_account), u32(RULE)],
        { smartAccount: { account: C.smart_account, verifier: C.ed25519_verifier, signer: owner, ruleIds: [0] } })),
  approve: ({ id }) =>
    run(`Owner fast-tracks #${id}`, () =>
      invoke(owner, C.veto_window_policy, "approve",
        [addr(C.smart_account), u32(RULE), u64(id)],
        { smartAccount: { account: C.smart_account, verifier: C.ed25519_verifier, signer: owner, ruleIds: [0] } })),
};

async function snapshot() {
  const [latest, pending, config, balance, shopBalance, frozen] = await Promise.all([
    server.getLatestLedger(),
    view(owner, C.veto_window_policy, "get_pending", [addr(C.smart_account), u32(RULE)]),
    view(owner, C.veto_window_policy, "get_config", [addr(C.smart_account), u32(RULE)]),
    view(owner, C.token_native_xlm_sac, "balance", [addr(C.smart_account)]),
    view(owner, C.token_native_xlm_sac, "balance", [addr(shop)]),
    view(owner, C.veto_window_policy, "is_frozen", [addr(C.smart_account), u32(RULE)]),
  ]);
  return toJson({ ledger: latest.sequence, pending, config, balance, shopBalance, frozen, feed: feed.slice(0, 200), contracts: C, explorer: EXPLORER, shop, rule: RULE });
}

// ---------- http ----------

// Only this page may act: every POST needs the random token embedded in the
// page, a same-origin Origin (when the browser sends one) and a local Host
// header, which blocks cross-site requests and DNS rebinding.
const TOKEN = randomBytes(24).toString("hex");
const LOCAL_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const html = () => readFileSync(path.join(here, "panel.html"), "utf8").replace("__VW_TOKEN__", TOKEN);
function allowed(req) {
  if (!LOCAL_HOSTS.has(req.headers.host)) return false;
  const origin = req.headers.origin;
  if (origin && !LOCAL_HOSTS.has(origin.replace(/^http:\/\//, ""))) return false;
  return req.headers["x-vw-token"] === TOKEN;
}

createServer(async (req, res) => {
  try {
    if (!LOCAL_HOSTS.has(req.headers.host)) return send(res, 403, "forbidden", "text/plain");
    if (req.method === "GET" && req.url === "/") return send(res, 200, html(), "text/html");
    if (req.method === "GET" && req.url === "/api/state") return send(res, 200, JSON.stringify(await snapshot()));
    if (req.method === "GET" && req.url === "/api/history.csv") return send(res, 200, historyCsv(), "text/csv");
    const m = /^\/api\/(pay|propose|cancel|approve|stop|unfreeze|drill)$/.exec(req.url);
    if (req.method === "POST" && m) {
      if (!allowed(req)) return send(res, 403, JSON.stringify({ ok: false, error: "forbidden: reload the panel" }));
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
