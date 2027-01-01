# Internal security review

**This is not an independent audit.** It was done by the same side that wrote the code, with an AI assistant. Testnet only, no real funds. It is here so that an outside auditor can start from something.

Scope: the `veto-window` contract v0.5, the demo scripts, the Try page and the MCP and x402 pieces. OpenZeppelin's contracts and the official x402 packages are used as they are and were not reviewed.

## What was run

| Check | Result |
|---|---|
| Unit tests (`cargo test`), one or more per threat in [THREAT_MODEL.md](THREAT_MODEL.md) where a test applies | 66 pass |
| Two random-operation tests against a small model of the rules | pass (included above) |
| `npm audit` on the demo's dependencies | 0 known vulnerabilities |
| Leaked key on testnet, script and Try page | frozen by the watcher; 15 XLM left in the script; 15 XLM and 25 test dollars in two Try page runs |
| Old agent key after it is replaced | refused `#3016` |
| Payment to an address off the allowlist | refused `#3245` |
| x402: the same signed payment sent twice | refused |
| x402: stock facilitator with this account | refuses it, as documented |
| MCP tools: bad address, stranger, large amount, vetoed payment | refused or put on hold, with the reason |

`cargo clippy` and `cargo audit` were not run: they are not installed on the machine used.

## Found and fixed in this round

- The Node watcher mixed the events of two rules of one account. It now follows each rule on its own.
- With two assets, a freeze reached only one of them. Now every rule of the agent is frozen, the attacked one first.
- In a browser run with two assets, the watcher froze the other rule before the attacked one, and two more payments went out.
- Failed phone alerts and webhooks were silent when the server answered with an error. They are now reported.

## Open, by design or not solved

- The burst rule is off chain. What leaves before the freeze depends on how fast the watcher is; the daily limit is the real cap.
- A policy can't see other rules of the account. Whoever sets it up must check that no other rule holds the agent's key.
- The Try page keeps every key in the browser without encryption. That is acceptable for testnet play money and nothing else.
- The downloaded agent and guardian files hold a testnet key in plain text.
- The facilitator's list of policy contracts is fixed by the seller. A wrong entry in it would hide that contract's events from one check.
- It depends on a release candidate of OpenZeppelin `stellar-accounts` (v0.9.0-rc.2).

## Where an outside auditor should look first

1. `enforce` and the matching of a payment with its proposal (`contracts/veto-window/src/storage.rs`).
2. Keyless rules: authorization with no signers, the rolling budget and the allowlist.
3. Storage lifetime of the configuration, the open proposals and the frozen flag.
4. `PolicyAwareFacilitator` in `demo/x402-kit.mjs`.
5. How the policy behaves next to other policies on the same rule.
