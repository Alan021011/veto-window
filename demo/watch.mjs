// Guardian watcher: the "someone has to watch" part, as a small service.
//
//   npm run watch                       the demo account (`npm run setup`)
//   node watch.mjs --wallet <file>      your own account from docs/try.html:
//                                       the file holds one guardian's testnet
//                                       key and the watcher's settings there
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
import { Keypair, scValToNative } from "@stellar/stellar-sdk";
import { addr, EXPLORER, invoke, keypair, server, sleep, u32, u64 } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const xlm = (stroops) => Number(BigInt(stroops)) / 1e7;
const short = (a) => `${String(a).slice(0, 5)}…${String(a).slice(-4)}`;

/** { account, contracts, guardian, rules: [{ rule, unit }], settings } */
function loadGuardian(file) {
  if (file) {
    const w = JSON.parse(readFileSync(file, "utf8"));
    if (w.kind !== "veto-window-guardian" || w.network !== "testnet") throw new Error(`${file} is not a Veto Window testnet guardian file`);
    return { account: w.account, contracts: w.contracts, guardian: Keypair.fromSecret(w.guardianSecret), rules: w.rules, settings: w.watch ?? {} };
  }
  const s = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8"));
  return { account: s.contracts.smart_account, contracts: s.contracts, guardian: keypair(s.identities.guardian.name), rules: [{ rule: s.agent_rule_id, unit: "XLM" }], settings: {} };
}

/**
 * Starts watching. Returns { stop(), alerts } where `alerts` is the list of
 * alert lines so far. Options override the env vars.
 */
export function startWatcher(opts = {}) {
  const { account: ACCOUNT, contracts: C, guardian, rules: RULES, settings } = loadGuardian(opts.wallet);
  const unitOf = (rule) => RULES.find((r) => r.rule === rule).unit;
  const webhook = opts.webhook ?? process.env.VW_WEBHOOK_URL;
  const ntfyTopic = opts.ntfyTopic ?? process.env.VW_NTFY_TOPIC ?? settings.ntfyTopic;
  const ntfyServer = process.env.VW_NTFY_SERVER ?? "https://ntfy.sh";
  const vetoAbove = opts.vetoAbove ?? (process.env.VW_VETO_ABOVE ? Number(process.env.VW_VETO_ABOVE) : settings.vetoAbove ?? null);
  const burst = opts.burst ?? (process.env.VW_BURST ? Number(process.env.VW_BURST) : null);
  const burstLedgers = opts.burstLedgers ?? Number(process.env.VW_BURST_LEDGERS ?? 60);
  const smallBurst = opts.smallBurst ?? (process.env.VW_SMALL_BURST ? Number(process.env.VW_SMALL_BURST) : settings.smallBurst ?? null);
  const smallVolume = opts.smallVolume ?? (process.env.VW_SMALL_VOLUME ? Number(process.env.VW_SMALL_VOLUME) : null);
  const log = opts.log ?? ((line) => console.log(line));

  const alerts = [];
  const seen = new Set();
  const seenIds = new Set(); // proposal ids already announced
  // Per rule: ledgers of recent proposals, [ledger, amount] of small payments.
  const recentOf = Object.fromEntries(RULES.map((r) => [r.rule, { recent: [], recentSmall: [] }]));
  let frozen = false;
  let freezing = false;
  let running = true;
  let cursor = null;

  async function alert(line, { urgent = false } = {}) {
    alerts.push(line);
    log(`[watch] ${line}`);
    if (ntfyTopic) {
      try {
        const res = await fetch(`${ntfyServer}/${encodeURIComponent(ntfyTopic)}`, {
          method: "POST",
          headers: { Title: "Veto Window", Priority: urgent ? "urgent" : "default", Tags: urgent ? "rotating_light" : "moneybag" },
          body: line,
        });
        if (!res.ok) throw new Error(`the server answered ${res.status}`);
      } catch (e) {
        log(`[watch] ntfy failed: ${e.message}`);
      }
    }
    if (webhook) {
      try {
        const res = await fetch(webhook, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: `Veto Window: ${line}`, content: `Veto Window: ${line}` }),
        });
        if (!res.ok) throw new Error(`it answered ${res.status}`);
      } catch (e) {
        log(`[watch] webhook failed: ${e.message}`);
      }
    }
  }

  async function act(rule, label, method, args) {
    try {
      const r = await invoke(guardian, C.veto_window_policy, method,
        [addr(ACCOUNT), u32(rule), addr(guardian.publicKey()), ...args], { signers: [guardian] });
      await alert(`${label}  ${EXPLORER}/tx/${r.hash}`);
      return r;
    } catch (e) {
      await alert(`${label} FAILED: ${e.message}`);
      return null;
    }
  }

  /** The agent has one rule per asset: all of them have to stop. */
  async function freezeAll(first) {
    let all = true;
    for (const { rule, unit } of [...RULES].sort((a, b) => (b.rule === first) - (a.rule === first))) {
      if (await isFrozen(rule)) continue;
      if (!(await act(rule, `guardian EMERGENCY STOP: all ${unit} proposals deleted, agent frozen`, "emergency_stop", []))) all = false;
    }
    return all;
  }

  async function freeze(first, reason) {
    if (freezing) return;
    freezing = true;
    try {
      await alert(`RULE: ${reason}, looks like a leaked agent key`, { urgent: true });
      // Only a confirmed stop counts: after a failure the agent can still pay.
      for (let attempt = 1; attempt <= 3 && !frozen; attempt++) {
        if (attempt > 1) await sleep(3000);
        frozen = await freezeAll(first);
      }
      if (!frozen) await alert("the agent is NOT frozen: the emergency stop failed 3 times. Freeze it by hand now.", { urgent: true });
    } finally {
      freezing = false;
    }
  }

  async function onProposal(rule, d, { late = false } = {}) {
    const unit = unitOf(rule);
    await alert(`${late ? "open proposal (made while the watcher was off)" : "proposal"} #${d.id}: ${xlm(d.amount)} ${unit} to ${short(d.to)} "${d.memo}", unlocks at ledger ${d.unlock_ledger}. Veto before then if it looks wrong.`, { urgent: true });
    if (vetoAbove !== null && !frozen && xlm(d.amount) > vetoAbove) {
      await act(rule, `guardian vetoes #${d.id} (above ${vetoAbove} ${unit})`, "cancel", [u64(d.id)]);
    }
  }

  async function onEvent(rule, name, d, ledger) {
    const unit = unitOf(rule), { recent, recentSmall } = recentOf[rule];
    if (name === "small_payment_allowed") {
      recentSmall.push([ledger, xlm(d.amount)]);
      while (recentSmall.length && recentSmall[0][0] < ledger - burstLedgers) recentSmall.shift();
      const volume = recentSmall.reduce((t, [, a]) => t + a, 0);
      await alert(`small payment: ${xlm(d.amount)} ${unit} to ${short(d.to)} (${recentSmall.length} for ${volume} ${unit} in the last ${burstLedgers} ledgers)`);
      if (!frozen && ((smallBurst && recentSmall.length >= smallBurst) || (smallVolume !== null && volume >= smallVolume))) {
        await freeze(rule, `${recentSmall.length} small payments for ${volume} ${unit} in ${burstLedgers} ledgers`);
      }
    } else if (name === "proposed") {
      seenIds.add(`${rule}:${d.id}`);
      recent.push(ledger);
      while (recent.length && recent[0] < ledger - burstLedgers) recent.shift();
      if (burst && !frozen && recent.length >= burst) {
        await alert(`proposal #${d.id}: ${xlm(d.amount)} ${unit} to ${short(d.to)} "${d.memo}"`, { urgent: true });
        await freeze(rule, `${recent.length} proposals in ${burstLedgers} ledgers`);
        return;
      }
      await onProposal(rule, d);
    } else if (name === "cancelled") {
      await alert(`proposal #${d.id} vetoed by ${short(d.guardian)}`);
    } else if (name === "executed") {
      await alert(`proposal #${d.id} executed: ${xlm(d.amount)} ${unit} paid`);
    } else if (name === "approved_early") {
      await alert(`proposal #${d.id} fast-tracked by the owner`);
    } else if (name === "emergency_stop") {
      frozen = RULES.length === 1 || (await Promise.all(RULES.map((r) => isFrozen(r.rule)))).every(Boolean);
      await alert(`${unit} rule frozen by ${short(d.guardian)}, ${d.cancelled} proposal(s) deleted`, { urgent: true });
    } else if (name === "unfrozen") {
      frozen = false;
      recent.length = 0;
      recentSmall.length = 0;
      await alert(`${unit} rule unfrozen by the owner`);
    }
  }

  const done = (async () => {
    cursor = (await server.getLatestLedger()).sequence;
    frozen = (await Promise.all(RULES.map((r) => isFrozen(r.rule)))).every(Boolean);
    // Catch up on proposals made while the watcher was off.
    try {
      const { view } = await import("./lib.mjs");
      for (const { rule } of RULES) {
        for (const p of await view(guardian, C.veto_window_policy, "get_pending", [addr(ACCOUNT), u32(rule)])) {
          seenIds.add(`${rule}:${p.id}`);
          await onProposal(rule, p, { late: true });
        }
      }
    } catch (e) {
      log(`[watch] could not read open proposals: ${e.message}`);
    }
    log(`[watch] watching ${short(ACCOUNT)}, ${RULES.map((r) => `rule ${r.rule} (${r.unit})`).join(" and ")}, from ledger ${cursor}` +
      `${vetoAbove !== null ? `, veto above ${vetoAbove}` : ""}` +
      `${burst ? `, emergency stop at ${burst} proposals / ${burstLedgers} ledgers` : ""}` +
      `${smallBurst ? `, emergency stop at ${smallBurst} small payments / ${burstLedgers} ledgers` : ""}` +
      `${smallVolume !== null ? `, or ${smallVolume} in small payments` : ""}` +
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
            const rule = ev.topic[2] ? scValToNative(ev.topic[2]) : null;
            if (account !== ACCOUNT || !RULES.some((r) => r.rule === rule)) continue;
            const name = scValToNative(ev.topic[0]);
            const d = scValToNative(ev.value);
            if (name === "proposed" && seenIds.has(`${rule}:${d.id}`)) continue; // announced at start
            await onEvent(rule, name, d, ev.ledger);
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

  async function isFrozen(rule) {
    try {
      const { view } = await import("./lib.mjs");
      return Boolean(await view(guardian, C.veto_window_policy, "is_frozen", [addr(ACCOUNT), u32(rule)]));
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
  const flag = process.argv.indexOf("--wallet");
  if (flag > 0 && !process.argv[flag + 1]) throw new Error("--wallet needs a file");
  startWatcher({ wallet: flag > 0 ? process.argv[flag + 1] : undefined });
}
