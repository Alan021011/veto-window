// Guardian watcher: the "someone has to watch" part, as a small service.
//
//   npm run watch
//
// It follows the Veto Window events of the demo smart account and:
//   - prints every proposal, veto, payment and emergency stop as an alert,
//     and sends it to the guardian's phone or chat if one of these is set:
//       VW_NTFY_TOPIC=<topic>   push notification through ntfy.sh: install
//                               the ntfy app and subscribe to the same topic
//                               (pick a long random name: topics are public)
//       VW_WEBHOOK_URL=<url>    POST JSON with `text` and `content`, which
//                               Slack and Discord incoming webhooks accept;
//   - acts with the guardian key when a rule fires (both optional):
//       VW_VETO_ABOVE=<xlm>     veto every proposal above this amount
//       VW_BURST=<n>            emergency stop when n proposals arrive
//       VW_BURST_LEDGERS=<l>    within l ledgers (default 60, ~5 min)
//
// The guardian can only stop payments, so a wrong rule costs a delay, never
// money. Keys come from the local `stellar keys` store, like the other scripts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { scValToNative } from "@stellar/stellar-sdk";
import { addr, EXPLORER, invoke, keypair, server, sleep, u32, u64 } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const xlm = (stroops) => Number(BigInt(stroops)) / 1e7;
const short = (a) => `${String(a).slice(0, 5)}…${String(a).slice(-4)}`;

/**
 * Starts watching. Returns { stop(), alerts } where `alerts` is the list of
 * alert lines so far. Options override the env vars.
 */
export function startWatcher(opts = {}) {
  const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8"));
  const C = state.contracts;
  const RULE = state.agent_rule_id;
  const guardian = keypair(state.identities.guardian.name);
  const webhook = opts.webhook ?? process.env.VW_WEBHOOK_URL;
  const ntfyTopic = opts.ntfyTopic ?? process.env.VW_NTFY_TOPIC;
  const ntfyServer = process.env.VW_NTFY_SERVER ?? "https://ntfy.sh";
  const vetoAbove = opts.vetoAbove ?? (process.env.VW_VETO_ABOVE ? Number(process.env.VW_VETO_ABOVE) : null);
  const burst = opts.burst ?? (process.env.VW_BURST ? Number(process.env.VW_BURST) : null);
  const burstLedgers = opts.burstLedgers ?? Number(process.env.VW_BURST_LEDGERS ?? 60);
  const log = opts.log ?? ((line) => console.log(line));

  const alerts = [];
  const seen = new Set();
  const recent = []; // ledgers of recent proposals
  let frozen = false;
  let running = true;
  let cursor = null;

  async function alert(line, { urgent = false } = {}) {
    alerts.push(line);
    log(`[watch] ${line}`);
    if (ntfyTopic) {
      try {
        await fetch(`${ntfyServer}/${encodeURIComponent(ntfyTopic)}`, {
          method: "POST",
          headers: { Title: "Veto Window", Priority: urgent ? "urgent" : "default", Tags: urgent ? "rotating_light" : "moneybag" },
          body: line,
        });
      } catch (e) {
        log(`[watch] ntfy failed: ${e.message}`);
      }
    }
    if (webhook) {
      try {
        await fetch(webhook, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: `Veto Window: ${line}`, content: `Veto Window: ${line}` }),
        });
      } catch (e) {
        log(`[watch] webhook failed: ${e.message}`);
      }
    }
  }

  async function act(label, method, args) {
    try {
      const r = await invoke(guardian, C.veto_window_policy, method,
        [addr(C.smart_account), u32(RULE), addr(guardian.publicKey()), ...args], { signers: [guardian] });
      await alert(`${label}  ${EXPLORER}/tx/${r.hash}`);
      return r;
    } catch (e) {
      await alert(`${label} FAILED: ${e.message}`);
      return null;
    }
  }

  async function onEvent(name, d, ledger) {
    if (name === "proposed") {
      await alert(`proposal #${d.id}: ${xlm(d.amount)} XLM to ${short(d.to)} "${d.memo}", unlocks at ledger ${d.unlock_ledger}. Veto before then if it looks wrong.`, { urgent: true });
      recent.push(ledger);
      while (recent.length && recent[0] < ledger - burstLedgers) recent.shift();
      if (burst && !frozen && recent.length >= burst) {
        frozen = true;
        await alert(`RULE: ${recent.length} proposals in ${burstLedgers} ledgers, looks like a leaked agent key`, { urgent: true });
        await act("guardian EMERGENCY STOP: all proposals deleted, agent frozen", "emergency_stop", []);
        return;
      }
      if (vetoAbove !== null && !frozen && xlm(d.amount) > vetoAbove) {
        await act(`guardian vetoes #${d.id} (above ${vetoAbove} XLM)`, "cancel", [u64(d.id)]);
      }
    } else if (name === "cancelled") {
      await alert(`proposal #${d.id} vetoed by ${short(d.guardian)}`);
    } else if (name === "executed") {
      await alert(`proposal #${d.id} executed: ${xlm(d.amount)} XLM paid`);
    } else if (name === "approved_early") {
      await alert(`proposal #${d.id} fast-tracked by the owner`);
    } else if (name === "emergency_stop") {
      frozen = true;
      await alert(`rule frozen by ${short(d.guardian)}, ${d.cancelled} proposal(s) deleted`, { urgent: true });
    } else if (name === "unfrozen") {
      frozen = false;
      recent.length = 0;
      await alert("rule unfrozen by the owner");
    }
  }

  const done = (async () => {
    cursor = (await server.getLatestLedger()).sequence;
    frozen = await isFrozen();
    log(`[watch] watching ${short(C.smart_account)} rule ${RULE} from ledger ${cursor}` +
      `${vetoAbove !== null ? `, veto above ${vetoAbove} XLM` : ""}` +
      `${burst ? `, emergency stop at ${burst} proposals / ${burstLedgers} ledgers` : ""}` +
      `${ntfyTopic ? ", phone alerts on (ntfy)" : ""}${webhook ? ", webhook on" : ""}${frozen ? " (rule is frozen)" : ""}`);
    while (running) {
      try {
        const latest = (await server.getLatestLedger()).sequence;
        const res = await server.getEvents({
          startLedger: cursor,
          filters: [{ type: "contract", contractIds: [C.veto_window_policy] }],
          limit: 100,
        });
        for (const ev of res.events) {
          if (seen.has(ev.id)) continue;
          seen.add(ev.id);
          const account = ev.topic[1] ? scValToNative(ev.topic[1]) : null;
          if (account !== C.smart_account) continue;
          await onEvent(scValToNative(ev.topic[0]), scValToNative(ev.value), ev.ledger);
        }
        cursor = Math.max(cursor, latest - 1);
      } catch (e) {
        log(`[watch] ${e.message}`);
      }
      await sleep(3000);
    }
  })();

  async function isFrozen() {
    try {
      const { view } = await import("./lib.mjs");
      return Boolean(await view(guardian, C.veto_window_policy, "is_frozen", [addr(C.smart_account), u32(RULE)]));
    } catch {
      return false;
    }
  }

  return {
    alerts,
    async stop() {
      running = false;
      await done;
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startWatcher();
}
