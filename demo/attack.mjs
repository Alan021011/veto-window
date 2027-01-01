// Attack drill: the agent key leaks, the guardian watcher stops it, and the
// owner rotates the key for real.
//
//   npm run attack
//
// The attacker holds the agent key and pays only the ALLOWED shop, so
// OpenZeppelin's recipient_guard does not help here: this isolates what Veto
// Window and the watcher add. The watcher (watch.mjs) runs in this process
// with one rule: 3 small payments within 60 ledgers look like a leaked key, so
// the guardian calls `emergency_stop`.
//   1. attacker drains with small payments     -> watcher freezes after 3
//   2. attacker tries another small payment    -> refused #4113 Frozen
//   3. attacker queues a large payment         -> refused #4113 Frozen
//   4. owner rotates the key: adds a new signer to the agent rule, removes the
//      leaked one, points Veto Window at the new agent (set_params), unfreezes
//   5. leaked key pays or proposes             -> refused (no longer a signer)
//   6. new key pays                            -> works
// The new key is a fresh `stellar keys` identity; .state.json is updated so the
// other scripts use it from now on.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  addr, cli, contractMap, enumVal, errorCode, EXPLORER, externalSigner, i128, invoke, keypair, NETWORK,
  Refused, sleep, str, struct, u32, vec, view, XLM,
} from "./lib.mjs";
import { startWatcher } from "./watch.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const statePath = path.join(here, ".state.json");
const state = JSON.parse(readFileSync(statePath, "utf8"));
const C = state.contracts;
const RULE = state.agent_rule_id;
const owner = keypair(state.identities.owner.name);
const leaked = keypair(state.identities.agent.name);
const guardian = keypair(state.identities.guardian.name);
const shop = state.identities.shop.address;
const authAs = (kp) => ({ account: C.smart_account, verifier: C.ed25519_verifier, signer: kp, ruleIds: [RULE] });
const ownerAuth = { account: C.smart_account, verifier: C.ed25519_verifier, signer: owner, ruleIds: [0] };
const link = (h) => `${EXPLORER}/tx/${h}`;
const log = [];

const frozen = () => view(guardian, C.veto_window_policy, "is_frozen", [addr(C.smart_account), u32(RULE)]);
const asOwner = (contract, method, args) => invoke(owner, contract, method, args, { smartAccount: ownerAuth });

async function attempt(label, fn, expected) {
  process.stdout.write(`   ${label} -> `);
  try {
    const r = await fn();
    console.log(`done  ${link(r.hash)}`);
    log.push({ step: label, outcome: "ok", tx: r.hash });
    if (expected !== null) throw new Error(`expected refusal #${expected}`);
    return r;
  } catch (e) {
    if (!(e instanceof Refused)) {
      // The leaked key cannot even produce the signature the contract asks for.
      if (expected === "any" && /no signer for auth entry/.test(e.message)) {
        console.log("REFUSED: needs the new agent's signature");
        log.push({ step: label, outcome: "refused", error: "needs the new agent's signature" });
        return null;
      }
      throw e;
    }
    const code = errorCode(e);
    console.log(`REFUSED #${code}${code === 4113 ? " Frozen (emergency stop)" : code === 3016 ? " UnauthorizedSigner (key removed from the rule)" : ""}`);
    log.push({ step: label, outcome: "refused", error_code: code });
    if (expected !== "any" && code !== expected) throw new Error(`expected ${expected === null ? "success" : "#" + expected}, got #${code}`);
    return null;
  }
}

const propose = (kp, xlm) => () => invoke(kp, C.veto_window_policy, "propose",
  [addr(C.smart_account), u32(RULE), addr(shop), i128(XLM(xlm)), str("urgent supplier payment")], { signers: [kp] });
const pay = (kp, xlm) => () => invoke(kp, C.token_native_xlm_sac, "transfer",
  [addr(C.smart_account), addr(shop), i128(XLM(xlm))], { smartAccount: authAs(kp) });

/** Replaces the leaked agent key with a fresh one, on the smart account and in Veto Window. */
async function rotate() {
  const name = `${state.identities.agent.name.replace(/(-r[0-9a-z]{8})+$/, "")}-r${Date.now().toString(36)}`;
  console.log(`   creating and funding new agent identity ${name}`);
  cli(["keys", "generate", name, "--network", NETWORK, "--fund"]);
  const fresh = keypair(name);

  await attempt("owner adds the new agent key to the agent rule", () =>
    asOwner(C.smart_account, "add_signer", [u32(RULE), externalSigner(C.ed25519_verifier, fresh)]), null);
  const rule = await view(owner, C.smart_account, "get_context_rule", [u32(RULE)]);
  const i = rule.signers.findIndex((sg) => sg[0] === "External" && Buffer.from(sg[2]).equals(Buffer.from(leaked.rawPublicKey())));
  if (i < 0) throw new Error("leaked key not found on the agent rule");
  await attempt("owner removes the leaked key from the agent rule", () =>
    asOwner(C.smart_account, "remove_signer", [u32(RULE), u32(rule.signer_ids[i])]), null);

  const c = await view(owner, C.veto_window_policy, "get_config", [addr(C.smart_account), u32(RULE)]);
  await attempt("owner points Veto Window at the new agent (set_params)", () =>
    asOwner(C.veto_window_policy, "set_params", [addr(C.smart_account), u32(RULE), struct({
      agent: addr(fresh.publicKey()),
      delay_ledgers: u32(c.delay_ledgers),
      expiry_ledgers: u32(c.expiry_ledgers),
      guardians: vec(c.guardians.map((g) => addr(g))),
      threshold: i128(c.threshold),
      tiers: vec(c.tiers.map((t) => struct({ above: i128(t.above), delay_ledgers: u32(t.delay_ledgers) }))),
    })]), null);

  state.identities.agent = { name, address: fresh.publicKey() };
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  return fresh;
}

async function main() {
  if (await frozen()) {
    console.log("The rule is frozen from an earlier run; the owner unfreezes it first.");
    await asOwner(C.veto_window_policy, "unfreeze", [addr(C.smart_account), u32(RULE)]);
  }
  const watcher = startWatcher({ smallBurst: 3, burstLedgers: 60, vetoAbove: null, log: (l) => console.log("   " + l) });
  await sleep(4000);

  console.log("\n1. Attacker with the leaked agent key drains the ALLOWED shop with small payments");
  for (let n = 0; n < 3; n++) await attempt("pay 5 XLM to the shop", pay(leaked, 5), null);

  console.log("\n   ...the watcher counts the small payments and calls emergency_stop");
  for (let i = 0; i < 40 && !(await frozen()); i++) await sleep(2000);
  if (!(await frozen())) throw new Error("the watcher did not freeze the rule");
  await sleep(4000); // let the watcher print its alert

  console.log("\n2. Attacker tries one more small payment");
  await attempt("pay 5 XLM to the shop", pay(leaked, 5), 4113);
  console.log("\n3. Attacker tries to queue a large payment to the shop");
  await attempt("propose 90 XLM", propose(leaked, 90), 4113);

  console.log("\n4. Owner rotates the agent key, then unfreezes");
  const fresh = await rotate();
  await attempt("owner unfreezes (admin rule)", () =>
    asOwner(C.veto_window_policy, "unfreeze", [addr(C.smart_account), u32(RULE)]), null);

  console.log("\n5. The leaked key is now useless");
  await attempt("leaked key pays 5 XLM", pay(leaked, 5), "any");
  await attempt("leaked key proposes 90 XLM", propose(leaked, 90), "any");

  console.log("\n6. The new key works");
  await attempt("new key pays 5 XLM", pay(fresh, 5), null);

  await sleep(6000);
  await watcher.stop();
  log.push({ new_agent: fresh.publicKey(), watcher_alerts: watcher.alerts });
  writeFileSync(path.join(here, "last-attack.json"), JSON.stringify(log, null, 2));
  console.log("\nThe leaked key got 15 XLM out (3 small payments, to the allowed shop) before the freeze,");
  console.log("then nothing: the rule was frozen and the key was rotated. Wrote demo/last-attack.json");
}

main().catch((e) => {
  console.error("\nAttack drill failed:", e.message ?? e);
  process.exit(1);
});
