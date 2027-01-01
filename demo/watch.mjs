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
//       VW_SMALL_BURST=<n>      emergency stop when n small (instant) payments
//       VW_SMALL_VOLUME=<xlm>   or this much in small payments happen within
//                               the same VW_BURST_LEDGERS window: a leaked key
//                               can drain below the threshold too
//
// On start it reads the open proposals from the contract (get_pending), so a
// proposal made while the watcher was down is still announced and checked.
//
// The guardian can only stop payments, so a wrong rule never costs money,
// but it can stop the agent (even small payments) until the owner unfreezes. Keys come from the local `stellar keys` store, like the other scripts.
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
  const smallBurst = opts.smallBurst ?? (process.env.VW_SMALL_BURST ? Number(process.env.VW_SMALL_BURST) : null);
  const smallVolume = opts.smallVolume ?? (process.env.VW_SMALL_VOLUME ? Number(process.env.VW_SMALL_VOLUME) : null);
  const log = opts.log ?? ((line) => console.log(line));

  const alerts = [];
  const seen = new Set();
  const seenIds = new Set(); // proposal ids already announced
  const recent = []; // ledgers of recent proposals
  const recentSmall = []; // [ledger, xlm] of recent small payments
  let frozen = false;
  let freezing = false;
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

  async function freeze(reason) {
    if (freezing) return;
    freezing = true;
    try {
      await alert(`RULE: ${reason}, looks like a leaked agent key`, { urgent: true });
      // Only a confirmed stop counts: after a failure the agent can still pay.
      for (let attempt = 1; attempt <= 3 && !frozen; attempt++) {
        if (attempt > 1) await sleep(3000);
        frozen = Boolean(await act("guardian EMERGENCY STOP: all proposals deleted, agent frozen", "emergency_stop", []));
      }
      if (!frozen) await alert("the agent is NOT frozen: the emergency stop failed 3 times. Freeze it by hand now.", { urgent: true });
    } finally {
      freezing = false;
    }
  }

  async function onProposal(d, { late = false } = {}) {
    await alert(`${late ? "open proposal (made while the watcher was off)" : "proposal"} #${d.id}: ${xlm(d.amount)} XLM to ${short(d.to)} "${d.memo}", unlocks at ledger ${d.unlock_ledger}. Veto before then if it looks wrong.`, { urgent: true });
    if (vetoAbove !== null && !frozen && xlm(d.amount) > vetoAbove) {
      await act(`guardian vetoes #${d.id} (above ${vetoAbove} XLM)`, "cancel", [u64(d.id)]);
    }
  }

  async function onEvent(name, d, ledger) {
    if (name === "small_payment_allowed") {
      recentSmall.push([ledger, xlm(d.amount)]);
      while (recentSmall.length && recentSmall[0][0] < ledger - burstLedgers) recentSmall.shift();
      const volume = recentSmall.reduce((t, [, a]) => t + a, 0);
      await alert(`small payment: ${xlm(d.amount)} XLM to ${short(d.to)} (${recentSmall.length} for ${volume} XLM in the last ${burstLedgers} ledgers)`);
      if (!frozen && ((smallBurst && recentSmall.length >= smallBurst) || (smallVolume !== null && volume >= smallVolume))) {
        await freeze(`${recentSmall.length} small payments for ${volume} XLM in ${burstLedgers} ledgers`);
      }
    } else if (name === "proposed") {
      seenIds.add(String(d.id));
      recent.push(ledger);
      while (recent.length && recent[0] < ledger - burstLedgers) recent.shift();
      if (burst && !frozen && recent.length >= burst) {
        await alert(`proposal #${d.id}: ${xlm(d.amount)} XLM to ${short(d.to)} "${d.memo}"`, { urgent: true });
        await freeze(`${recent.length} proposals in ${burstLedgers} ledgers`);
        return;
      }
      await onProposal(d);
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
      recentSmall.length = 0;
      await alert("rule unfrozen by the owner");
    }
  }

  const done = (async () => {
    cursor = (await server.getLatestLedger()).sequence;
    frozen = await isFrozen();
    // Catch up on proposals made while the watcher was off.
    try {
      const { view } = await import("./lib.mjs");
      const open = await view(guardian, C.veto_window_policy, "get_pending", [addr(C.smart_account), u32(RULE)]);
      for (const p of open) {
        seenIds.add(String(p.id));
        await onProposal(p, { late: true });
      }
    } catch (e) {
      log(`[watch] could not read open proposals: ${e.message}`);
    }
    log(`[watch] watching ${short(C.smart_account)} rule ${RULE} from ledger ${cursor}` +
      `${vetoAbove !== null ? `, veto above ${vetoAbove} XLM` : ""}` +
      `${burst ? `, emergency stop at ${burst} proposals / ${burstLedgers} ledgers` : ""}` +
      `${smallBurst ? `, emergency stop at ${smallBurst} small payments / ${burstLedgers} ledgers` : ""}` +
      `${smallVolume !== null ? `, or ${smallVolume} XLM of small payments` : ""}` +
      `${ntfyTopic ? ", phone alerts on (ntfy)" : ""}${webhook ? ", webhook on" : ""}${frozen ? " (rule is frozen)" : ""}`);
    while (running) {
      try {
        const latest = (await server.getLatestLedger()).sequence;
        const filters = [{ type: "contract", contractIds: [C.veto_window_policy] }];
        let res = await server.getEvents({ startLedger: cursor, filters, limit: 100 });
        let reached = cursor;
        for (let page = 0; page < 200; page++) {
          for (const ev of res.events) {
            if (seen.has(ev.id)) continue;
            seen.add(ev.id);
            const account = ev.topic[1] ? scValToNative(ev.topic[1]) : null;
            if (account !== C.smart_account) continue;
            const name = scValToNative(ev.topic[0]);
            const d = scValToNative(ev.value);
            if (name === "proposed" && seenIds.has(String(d.id))) continue; // announced at start
            await onEvent(name, d, ev.ledger);
          }
          // The RPC scans a limited ledger range per call, so a short or empty
          // page does not mean caught up: follow the cursor to the latest ledger.
          reached = Number(BigInt(String(res.cursor).split("-")[0]) >> 32n);
          if (res.events.length < 100 && reached >= latest - 1) break;
          res = await server.getEvents({ cursor: res.cursor, filters, limit: 100 });
        }
        cursor = Math.max(cursor, Math.min(reached, latest - 1));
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
