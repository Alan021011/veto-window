// Attack drill: the agent key leaks, and the guardian watcher stops it.
//
//   npm run attack
//
// Runs the watcher (watch.mjs) in this process with one rule: 3 proposals
// within 60 ledgers look like a leaked key, so the guardian calls
// `emergency_stop`. Then the "attacker", holding the agent key, tries to:
//   1. queue three large payments in a row  -> the watcher freezes the rule
//   2. slip out a small payment             -> refused #4113 Frozen
//   3. queue another large one              -> refused #4113 Frozen
// Finally the owner (admin rule) unfreezes, as it would after rotating the
// agent key with `set_params`, and a small payment goes through again.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  addr, errorCode, EXPLORER, i128, invoke, keypair, Refused, sleep, str, u32, view, XLM,
} from "./lib.mjs";
import { startWatcher } from "./watch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8"));
const C = state.contracts;
const RULE = state.agent_rule_id;
const owner = keypair(state.identities.owner.name);
const agent = keypair(state.identities.agent.name);
const guardian = keypair(state.identities.guardian.name);
const shop = state.identities.shop.address;
const attackerWallet = state.identities.guardian2.address; // any address not on the allowlist
const agentAuth = { account: C.smart_account, verifier: C.ed25519_verifier, signer: agent, ruleIds: [RULE] };
const ownerAuth = { account: C.smart_account, verifier: C.ed25519_verifier, signer: owner, ruleIds: [0] };
const link = (h) => `${EXPLORER}/tx/${h}`;
const log = [];

const frozen = () => view(guardian, C.veto_window_policy, "is_frozen", [addr(C.smart_account), u32(RULE)]);

async function attempt(label, fn, expected) {
  process.stdout.write(`   ${label} -> `);
  try {
    const r = await fn();
    console.log(`done  ${link(r.hash)}`);
    log.push({ step: label, outcome: "ok", tx: r.hash });
    if (expected !== null) throw new Error(`expected refusal #${expected}`);
    return r;
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    const code = errorCode(e);
    console.log(`REFUSED #${code}${code === 4113 ? " Frozen (emergency stop)" : ""}`);
    log.push({ step: label, outcome: "refused", error_code: code });
    if (code !== expected) throw new Error(`expected ${expected === null ? "success" : "#" + expected}, got #${code}`);
    return null;
  }
}

const propose = (xlm) => () => invoke(agent, C.veto_window_policy, "propose",
  [addr(C.smart_account), u32(RULE), addr(attackerWallet), i128(XLM(xlm)), str("urgent supplier payment")], { signers: [agent] });
const pay = (to, xlm) => () => invoke(agent, C.token_native_xlm_sac, "transfer",
  [addr(C.smart_account), addr(to), i128(XLM(xlm))], { smartAccount: agentAuth });

async function main() {
  if (await frozen()) {
    console.log("The rule is frozen from an earlier run; the owner unfreezes it first.");
    await invoke(owner, C.veto_window_policy, "unfreeze", [addr(C.smart_account), u32(RULE)], { smartAccount: ownerAuth });
  }
  const watcher = startWatcher({ burst: 3, burstLedgers: 60, vetoAbove: null, log: (l) => console.log("   " + l) });
  await sleep(4000);

  console.log("\n1. Attacker with the leaked agent key queues large payments to its own wallet");
  for (const amount of [60, 70, 80]) await attempt(`propose ${amount} XLM`, propose(amount), null);

  console.log("\n   ...the watcher sees the burst and calls emergency_stop");
  for (let i = 0; i < 40 && !(await frozen()); i++) await sleep(2000);
  if (!(await frozen())) throw new Error("the watcher did not freeze the rule");
  await sleep(4000); // let the watcher print its alert

  console.log("\n2. Attacker tries a small payment instead (under the threshold)");
  await attempt("pay 5 XLM to the shop", pay(shop, 5), 4113);
  console.log("\n3. Attacker tries to queue another large payment");
  await attempt("propose 90 XLM", propose(90), 4113);
  const pending = await view(owner, C.veto_window_policy, "get_pending", [addr(C.smart_account), u32(RULE)]);
  console.log(`   open proposals left: ${pending.length}`);

  console.log("\n4. Owner rotates the agent key (set_params, not shown) and unfreezes");
  await attempt("owner unfreezes (admin rule)", () => invoke(owner, C.veto_window_policy, "unfreeze",
    [addr(C.smart_account), u32(RULE)], { smartAccount: ownerAuth }), null);
  await attempt("small payment works again", pay(shop, 5), null);

  await sleep(6000);
  await watcher.stop();
  log.push({ watcher_alerts: watcher.alerts });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path.join(here, "last-attack.json"), JSON.stringify(log, null, 2));
  console.log("\nThe leaked key moved 0 XLM to the attacker. Wrote demo/last-attack.json");
}

main().catch((e) => {
  console.error("\nAttack drill failed:", e.message ?? e);
  process.exit(1);
});
