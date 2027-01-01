// Deploys a fresh Veto Window demo on Stellar testnet and writes demo/.state.json.
//
//   stellar contract build      (from the repo root, once)
//   cd demo && npm install && npm run setup
//
// Identities (created and funded with friendbot if missing), override with env vars:
//   VW_OWNER (default vw-owner)       admin key of the smart account, pays fees
//   VW_AGENT (default vw-agent)       the AI agent's key
//   VW_GUARDIAN (default vw-guardian)     first guardian: may veto large payments
//   VW_GUARDIAN2 (default vw-guardian2)   second guardian: may veto too
//   VW_SHOP (default vw-shop)         the only allowed recipient
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  addr, cli, contractMap, enumVal, externalSigner, i128, invoke, keypair, none, NETWORK,
  str, struct, u32, vec, view, XLM, EXPLORER,
} from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmDir = path.join(here, "..", "target", "wasm32v1-none", "release");
const names = {
  owner: process.env.VW_OWNER ?? "vw-owner",
  agent: process.env.VW_AGENT ?? "vw-agent",
  guardian: process.env.VW_GUARDIAN ?? "vw-guardian",
  guardian2: process.env.VW_GUARDIAN2 ?? "vw-guardian2",
  shop: process.env.VW_SHOP ?? "vw-shop",
};

// Demo parameters (XLM amounts). Delays are short on purpose: 12 ledgers ~ 1 minute.
export const PARAMS = {
  threshold: 10, // payments up to 10 XLM pass at once
  delayLedgers: 12, // larger ones wait ~1 minute (the contract's minimum)
  tierAbove: 100, // payments above 100 XLM ...
  tierDelayLedgers: 36, // ... wait ~3 minutes
  expiryLedgers: 720, // and stay usable ~1 hour after that
  spendingLimit: 500, // OpenZeppelin spending_limit: 500 XLM per day
  periodLedgers: 17280,
  accountFunding: 400, // XLM moved into the smart account (demo + agent spend ~135)
};

function ensureIdentity(name) {
  try {
    return cli(["keys", "address", name]);
  } catch {
    console.log(`   creating and funding identity ${name}`);
    cli(["keys", "generate", name, "--network", NETWORK, "--fund"]);
    return cli(["keys", "address", name]);
  }
}

function deploy(wasm, ctorArgs = []) {
  const args = ["contract", "deploy", "--wasm", path.join(wasmDir, wasm), "--source", names.owner, "--network", NETWORK];
  if (ctorArgs.length) args.push("--", ...ctorArgs);
  return cli(args).split(/\s+/).pop();
}

async function main() {
  console.log("1. Identities");
  for (const n of Object.values(names)) console.log(`   ${n}: ${ensureIdentity(n)}`);
  const owner = keypair(names.owner);
  const agent = keypair(names.agent);
  const guardian = keypair(names.guardian);
  const guardian2 = keypair(names.guardian2);
  const shop = keypair(names.shop);

  const partialPath = path.join(here, ".partial.json");
  let deployed;
  if (process.env.VW_RESUME && existsSync(partialPath)) {
    deployed = JSON.parse(readFileSync(partialPath, "utf8"));
    console.log("2-3. Reusing contracts from demo/.partial.json");
  } else {
    console.log("2. Deploying contracts (takes a minute)");
    const token = cli(["contract", "id", "asset", "--asset", "native", "--network", NETWORK]);
    const verifier = deploy("oz_ed25519_verifier_example.wasm");
    const spendingLimit = deploy("oz_spending_limit_policy_example.wasm");
    const recipientGuard = deploy("oz_recipient_guard_policy_example.wasm");
    const vetoWindow = deploy("veto_window.wasm");
    const ownerKey = Buffer.from(owner.rawPublicKey()).toString("hex");
    const account = deploy("oz_account_example.wasm", [
      "--name", "owner",
      "--signers", JSON.stringify([{ External: [verifier, ownerKey] }]),
      "--policies", "{}",
    ]);
    deployed = { token, verifier, spendingLimit, recipientGuard, vetoWindow, account };
    console.log(`3. Funding the smart account with ${PARAMS.accountFunding} XLM`);
    cli([
      "contract", "invoke", "--id", token, "--source", names.owner, "--network", NETWORK, "--",
      "transfer", "--from", names.owner, "--to", account, "--amount", XLM(PARAMS.accountFunding).toString(),
    ]);
    writeFileSync(partialPath, JSON.stringify(deployed, null, 2));
  }
  const { token, verifier, spendingLimit, recipientGuard, vetoWindow, account } = deployed;
  for (const [k, v] of Object.entries(deployed)) console.log(`   ${k.padEnd(15)} ${v}`);

  console.log("4. Owner adds the agent rule: XLM transfers only, with 3 policies");
  const policies = contractMap([
    [spendingLimit, struct({ period_ledgers: u32(PARAMS.periodLedgers), spending_limit: i128(XLM(PARAMS.spendingLimit)) })],
    [recipientGuard, struct({ recipients: vec([addr(shop.publicKey())]) })],
    [vetoWindow, struct({
      agent: addr(agent.publicKey()),
      delay_ledgers: u32(PARAMS.delayLedgers),
      expiry_ledgers: u32(PARAMS.expiryLedgers),
      guardians: vec([addr(guardian.publicKey()), addr(guardian2.publicKey())]),
      threshold: i128(XLM(PARAMS.threshold)),
      tiers: vec([struct({ above: i128(XLM(PARAMS.tierAbove)), delay_ledgers: u32(PARAMS.tierDelayLedgers) })]),
    })],
  ]);
  const added = await invoke(owner, account, "add_context_rule", [
    enumVal("CallContract", addr(token)),
    str("agent"),
    none(),
    vec([externalSigner(verifier, agent)]),
    policies,
  ], { smartAccount: { account, verifier, signer: owner, ruleIds: [0] } });
  const agentRuleId = added.result.id;
  console.log(`   rule id ${agentRuleId}  tx ${EXPLORER}/tx/${added.hash}`);

  console.log("5. Safety check (threat T10): the agent key must not sit on a Default rule");
  const count = await view(owner, account, "get_context_rules_count");
  for (let id = 0; id <= agentRuleId; id++) {
    let rule;
    try { rule = await view(owner, account, "get_context_rule", [u32(id)]); } catch { continue; }
    const hasAgent = rule.signers.some(
      (sg) => sg[0] === "External" && Buffer.from(sg[2]).equals(Buffer.from(agent.rawPublicKey())),
    );
    if (id === agentRuleId && !hasAgent) throw new Error("agent key missing from its rule");
    if (rule.context_type[0] === "Default" && hasAgent) {
      throw new Error(`refusing: rule ${id} is a Default rule holding the agent key`);
    }
  }
  console.log(`   ok (${count} rules, agent key only on rule ${agentRuleId})`);

  const state = {
    network: NETWORK,
    identities: Object.fromEntries(Object.entries(names).map(([k, n]) => [k, { name: n, address: keypair(n).publicKey() }])),
    contracts: { token_native_xlm_sac: token, ed25519_verifier: verifier, spending_limit_policy: spendingLimit,
      recipient_guard_policy: recipientGuard, veto_window_policy: vetoWindow, smart_account: account },
    agent_rule_id: agentRuleId,
    params: PARAMS,
    setup_txs: { add_agent_rule: added.hash },
  };
  writeFileSync(path.join(here, ".state.json"), JSON.stringify(state, null, 2));
  console.log("Done. Wrote demo/.state.json. Next: npm run demo");
}


main().catch((e) => {
  console.error("\nSetup failed:", e.message ?? e);
  process.exit(1);
});
