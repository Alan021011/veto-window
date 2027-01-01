// An MCP server that gives any LLM agent a wallet with limits: the tools
// pay through the smart account, so Veto Window and the OpenZeppelin policies
// decide, whatever the model was talked into.
//
//   claude mcp add veto-window -- node <repo>/demo/mcp.mjs
//   claude mcp add veto-window -- node <repo>/demo/mcp.mjs --wallet <file>
//
// Without --wallet it uses the demo account (`npm run setup`) and the agent key
// in the local `stellar keys` store. With --wallet it reads the file that the
// "Connect your own AI" button of docs/try.html downloads: a testnet account
// and the agent's testnet key, nothing of the owner or the guardians.
//
// The model never sees the key, and no tool can veto, release or change rules.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import * as z from "zod/v4";
import {
  addr, errorCode, EXPLORER, fitMemo, i128, invoke, keypair, Refused, server as rpcServer, sleep, str, u32, view,
} from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = 5; // seconds per ledger, roughly

export function loadWallet(file) {
  if (file) {
    const w = JSON.parse(readFileSync(file, "utf8"));
    if (w.kind !== "veto-window-agent" || w.network !== "testnet") throw new Error(`${file} is not a Veto Window testnet agent file`);
    return { account: w.account, rule: w.rule, contracts: w.contracts, agent: Keypair.fromSecret(w.agentSecret), shop: w.shop };
  }
  const s = JSON.parse(readFileSync(path.join(here, ".state.json"), "utf8"));
  return { account: s.contracts.smart_account, rule: s.agent_rule_id, contracts: s.contracts, agent: keypair(s.identities.agent.name), shop: s.identities.shop.address };
}

const WHY = {
  3016: "the agent's key is no longer on the account: the owner replaced it",
  3221: "it would go over the account's spending limit",
  3245: "the recipient is not on the owner's allowlist",
  4106: "no released proposal matches: it was vetoed, or never proposed",
  4107: "it is still on hold",
  4108: "the proposal expired",
  4109: "too many payments are already on hold",
  4113: "a guardian froze this agent; only the owner can lift it",
  4117: "it would go over this rule's own budget",
};

/** The agent's wallet: everything the tools do, usable without MCP too. */
export function agentWallet({ account, rule, contracts: C, agent, shop }) {
  const on = [addr(account), u32(rule)];
  const read = (method) => view(agent, C.veto_window_policy, method, on);
  const ledger = async () => (await rpcServer.getLatestLedger()).sequence;
  const xlm = (s) => Number(BigInt(s)) / 1e7;
  const tx = (r) => `${EXPLORER}/tx/${r.hash}`;
  const describe = (p, now) => ({
    id: Number(p.id), to: p.to, amount_xlm: xlm(p.amount), reason: p.memo,
    state: now > p.expiry_ledger ? "expired" : now >= p.unlock_ledger ? "released" : "on hold",
    seconds_left: Math.max(0, (p.unlock_ledger - now) * SEC),
  });
  /** Policy refusals are answers, not failures: the model gets the reason. */
  async function guarded(fn) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      const code = errorCode(e);
      return { status: "refused", code, why: WHY[code] ?? "the account's policies refused it" };
    }
  }
  const transfer = (to, stroops) => invoke(agent, C.token_native_xlm_sac, "transfer", [addr(account), addr(to), i128(stroops)],
    { smartAccount: { account, verifier: C.ed25519_verifier, signer: agent, ruleIds: [rule] } });

  return {
    async status() {
      const [config, pending, frozen, balance, now] = await Promise.all([
        read("get_config"), read("get_pending"), read("is_frozen"), view(agent, C.token_native_xlm_sac, "balance", [addr(account)]), ledger(),
      ]);
      return {
        account, network: "Stellar testnet", balance_xlm: xlm(balance), frozen,
        pays_at_once_up_to_xlm: xlm(config.threshold), larger_payments_wait_seconds: config.delay_ledgers * SEC,
        known_shop: shop, on_hold: pending.map((p) => describe(p, now)),
      };
    },
    pay: ({ to, amount_xlm, reason }) => guarded(async () => {
      const stroops = BigInt(Math.round(amount_xlm * 1e7));
      const { threshold } = await read("get_config");
      if (stroops <= BigInt(threshold)) return { status: "paid", tx: tx(await transfer(to, stroops)) };
      const r = await invoke(agent, C.veto_window_policy, "propose", [...on, addr(to), i128(stroops), str(fitMemo(reason))], { signers: [agent] });
      const p = (await read("get_pending")).find((x) => BigInt(x.id) === BigInt(r.result));
      return { status: "on hold", ...(p ? describe(p, await ledger()) : { id: Number(r.result) }), tx: tx(r),
        next: "A guardian can veto it until the timer ends. Call finish_payment with this id to complete it." };
    }),
    finish: ({ id, wait_seconds = 90 }) => guarded(async () => {
      const until = Date.now() + Math.min(wait_seconds, 110) * 1000;
      for (;;) {
        const now = await ledger();
        const p = (await read("get_pending")).find((x) => Number(x.id) === id);
        if (!p) return { status: "not payable", why: "the payment is no longer on hold: a guardian vetoed it, or it was already paid" };
        const d = describe(p, now);
        if (d.state === "expired") return { status: "expired", why: WHY[4108] };
        if (d.state === "released") return { status: "paid", tx: tx(await transfer(p.to, BigInt(p.amount))) };
        if (Date.now() > until) return { status: "on hold", ...d, next: "Call finish_payment again." };
        await sleep(3000);
      }
    }),
  };
}

export function buildServer(wallet) {
  const mcp = new McpServer({ name: "veto-window", version: "0.6.0" });
  const answer = (fn) => async (args) => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(await fn(args ?? {}), null, 2) }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: `Stellar could not be reached or the transaction failed: ${e.message}` }] };
    }
  };
  mcp.registerTool("wallet_status", {
    title: "Wallet status",
    description: "Balance, limits, whether the agent is frozen, and the payments on hold.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, answer(wallet.status));
  mcp.registerTool("pay", {
    title: "Pay",
    description: "Pays XLM on Stellar testnet from the smart account. Small amounts go out at once. Larger ones are put on hold, where human guardians read the reason and can veto. Returns paid, on hold (with an id) or refused (with why).",
    inputSchema: z.object({
      to: z.string().refine((a) => StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a), "not a Stellar address").describe("Stellar address of the recipient (G... or C...)"),
      amount_xlm: z.number().positive().max(1e9).describe("Amount in XLM"),
      reason: z.string().min(1).describe("What the payment is for, in the guardian's words: who asked, which invoice. 140 bytes at most; longer text is cut."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  }, answer(wallet.pay));
  mcp.registerTool("finish_payment", {
    title: "Finish a payment on hold",
    description: "Waits for the timer of a payment on hold and sends it if nobody vetoed it. Returns paid, on hold (call again), not payable or expired.",
    inputSchema: z.object({
      id: z.number().int().nonnegative().describe("The id that pay returned"),
      wait_seconds: z.number().int().min(0).max(110).optional().describe("How long to wait for the timer. 90 by default."),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, answer(wallet.finish));
  return mcp;
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const i = process.argv.indexOf("--wallet");
  const wallet = agentWallet(loadWallet(i > 0 ? process.argv[i + 1] : null));
  serveStdio(() => buildServer(wallet));
}
