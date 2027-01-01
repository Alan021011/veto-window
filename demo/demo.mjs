// Runs the four Veto Window scenarios against the setup in demo/.state.json
// and writes every step (with transaction hashes) to demo/last-run.json.
//
//   npm run demo
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  addr, errorCode, EXPLORER, i128, invoke, keypair, Refused, server, str, u32, u64, view, waitForLedger, XLM,
} from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const state = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8"));
const C = state.contracts;
const RULE = state.agent_rule_id;

const ERRORS = {
  3245: "recipient_guard: RecipientNotAllowed",
  4106: "veto_window: NoMatchingProposal",
  4107: "veto_window: ProposalNotMatured",
  4108: "veto_window: ProposalExpired",
};

const owner = keypair(state.identities.owner.name);
const agent = keypair(state.identities.agent.name);
const guardian = keypair(state.identities.guardian.name);
const guardian2 = keypair(state.identities.guardian2.name);
const shop = state.identities.shop.address;
const stranger = state.identities.guardian.address; // not on the allowlist

const log = [];
const agentAuth = { account: C.smart_account, verifier: C.ed25519_verifier, signer: agent, ruleIds: [RULE] };

/** The agent asks the smart account to send `xlm` to `to`. */
/** `expected`: null if it must be paid, or the error code it must be refused with. */
async function agentPays(label, to, xlm, expected) {
  process.stdout.write(`   ${label}: agent sends ${xlm} XLM ... `);
  try {
    const r = await invoke(agent, C.token_native_xlm_sac, "transfer",
      [addr(C.smart_account), addr(to), i128(XLM(xlm))], { smartAccount: agentAuth });
    console.log(`PAID  ${EXPLORER}/tx/${r.hash}`);
    log.push({ step: label, outcome: "paid", amount_xlm: xlm, to, tx: r.hash });
    if (expected !== null) throw new Error(`expected refusal #${expected}, but it was paid`);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    const code = errorCode(e);
    console.log(`REFUSED  (#${code} ${ERRORS[code] ?? ""})`);
    log.push({ step: label, outcome: "refused", amount_xlm: xlm, to, error_code: code, error: ERRORS[code] ?? null });
    if (code !== expected) throw new Error(`expected ${expected === null ? "payment" : "#" + expected}, got #${code}: ${e.message}`);
  }
}

async function cancel(label, g, id) {
  const r = await invoke(g, C.veto_window_policy, "cancel",
    [addr(C.smart_account), u32(RULE), addr(g.publicKey()), u64(id)], { signers: [g] });
  console.log(`   ${label}: guardian ${g.publicKey().slice(0, 5)}… vetoes id ${id}  ${EXPLORER}/tx/${r.hash}`);
  log.push({ step: label, outcome: "vetoed", id: Number(id), guardian: g.publicKey(), tx: r.hash });
}

async function propose(label, xlm) {
  const r = await invoke(agent, C.veto_window_policy, "propose",
    [addr(C.smart_account), u32(RULE), addr(shop), i128(XLM(xlm)), str(`demo step ${label}`)], { signers: [agent] });
  const pending = (await view(owner, C.veto_window_policy, "get_pending", [addr(C.smart_account), u32(RULE)]))
    .find((p) => BigInt(p.id) === BigInt(r.result));
  console.log(`   ${label}: agent proposes ${xlm} XLM -> id ${r.result}, unlocks at ledger ${pending.unlock_ledger}  ${EXPLORER}/tx/${r.hash}`);
  log.push({ step: label, outcome: "proposed", id: Number(r.result), amount_xlm: xlm, unlock_ledger: pending.unlock_ledger, tx: r.hash });
  return { id: r.result, unlock: pending.unlock_ledger };
}

async function main() {
  const p = state.params;
  console.log(`Smart account ${C.smart_account}`);
  console.log(`Agent rule ${RULE}: spending_limit ${p.spendingLimit} XLM/day, allowlist [shop], veto_window threshold ${p.threshold} XLM,`);
  console.log(`  delay ${p.delayLedgers} ledgers (${p.tierDelayLedgers} above ${p.tierAbove} XLM), 2 guardians\n`);

  console.log("1. A small payment passes at once");
  await agentPays("1a small payment to the shop", shop, 5, null);
  await agentPays("1b small payment to a stranger (OpenZeppelin allowlist)", stranger, 5, 3245);

  console.log("\n2. A large payment without a proposal is refused");
  await agentPays("2 large payment, no proposal", shop, 50, 4106);

  console.log("\n3. Propose -> guardian vetoes -> refused");
  const vetoed = await propose("3a", 50);
  await cancel("3b first guardian", guardian, vetoed.id);
  await agentPays("3c large payment after the veto", shop, 50, 4106);

  console.log("\n4. Propose -> wait -> executes once");
  const ok = await propose("4a", 50);
  await agentPays("4b large payment before the wait is over", shop, 50, 4107);
  console.log(`   waiting for ledger ${ok.unlock} (~${p.delayLedgers * 5} s)`);
  await waitForLedger(ok.unlock);
  console.log("");
  await agentPays("4c large payment after the wait", shop, 50, null);
  await agentPays("4d same payment again (proposal was consumed)", shop, 50, 4106);

  console.log("\n5. Owner fast-track: an urgent payment the owner has checked");
  const urgent = await propose("5a", 40);
  const a = await invoke(owner, C.veto_window_policy, "approve",
    [addr(C.smart_account), u32(RULE), u64(urgent.id)],
    { smartAccount: { account: C.smart_account, verifier: C.ed25519_verifier, signer: owner, ruleIds: [0] } });
  console.log(`   5b: owner approves id ${urgent.id} (admin rule)  ${EXPLORER}/tx/${a.hash}`);
  log.push({ step: "5b owner approves", outcome: "approved", id: Number(urgent.id), tx: a.hash });
  await agentPays("5c large payment right after the approval", shop, 40, null);

  console.log(`\n6. Bigger amounts wait longer, and any guardian can veto`);
  const big = await propose("6a", 150);
  const now = (await server.getLatestLedger()).sequence;
  console.log(`   150 XLM is above the ${p.tierAbove} XLM tier: it waits ~${big.unlock - now} ledgers instead of ${p.delayLedgers}`);
  await cancel("6b second guardian", guardian2, big.id);
  await agentPays("6c payment after the second guardian's veto", shop, 150, 4106);

  const out = { network: state.network, contracts: C, agent_rule_id: RULE, params: p,
    finished_at_ledger: (await server.getLatestLedger()).sequence, steps: log };
  writeFileSync(path.join(here, "last-run.json"), JSON.stringify(out, null, 2));
  console.log("\nAll scenarios behaved as expected. Wrote demo/last-run.json");
}

main().catch((e) => {
  console.error("\nDemo failed:", e.message ?? e);
  process.exit(1);
});
