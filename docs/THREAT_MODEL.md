# Veto Window: design and threat model (v0.5)

## What it is

A reusable **policy contract** for OpenZeppelin Stellar smart accounts (`stellar-accounts`).
It adds the one guard the library does not have: **large agent payments wait in public, and a guardian can cancel them during the wait.**

OpenZeppelin already ships a spending limit, a recipient allowlist (`recipient_guard`), thresholds and social recovery.
Veto Window is meant to sit **next to them on the agent's context rule**, not to replace them.

## How it works

The agent's context rule is scoped to one token contract (for example testnet USDC), and the policy is installed on it with these parameters:

- `agent`: the address that may propose;
- `guardians`: one to five addresses; any one of them may veto;
- `threshold`: payments up to this amount pass at once (still counted by the spending limit, if installed);
- `delay_ledgers`: how long a larger payment waits (about 5 s per ledger);
- `tiers`: optional longer waits for larger amounts;
- `expiry_ledgers`: how long a matured payment stays usable before it lapses.

| Step | Who | Call | Effect |
|---|---|---|---|
| Small payment | agent | `token.transfer(account, to, amount ≤ threshold)` | `enforce` lets it through |
| Large payment, 1 | agent | `policy.propose(account, rule_id, to, amount, memo)` | stores a pending payment with `unlock = now + delay`; emits an event the guardian watches |
| Veto | guardian | `policy.cancel(account, rule_id, guardian, id)` | pending payment deleted; it can never execute |
| Large payment, 2 | agent | `token.transfer(account, to, amount)` after `unlock` | `enforce` finds a matured, uncancelled entry with the same `to` and `amount`, **consumes it**, lets it through |
| No matching entry, too early or expired | anyone | `token.transfer(...)` | `enforce` panics: refused |

The rule is simple: **a guardian can only remove a payment, never add or speed one up.** The agent can only propose: it can't cancel, shorten the wait or change parameters. Only the owner (the account's admin rule) can fast-track a proposal it has checked, or change parameters.

v0.5 adds keyless rules with their own budget and allowlist (T21 to T23), deletes open proposals when the agent or the limits change (T24, T25), and refuses at once a proposal that no longer fits the budget (T22). v0.3 added an emergency stop (T19, T20) and a model-based random test that checks thousands of random operations against a reference model. v0.2 additions: several guardians (any one can veto), owner fast-track (`approve`), and delay tiers (bigger amounts wait longer). See T16–T18.

## Assets

1. The smart account's token balance.
2. The policy's parameters (threshold, delay, guardian).
3. The pending payments queue.

## Actors and trust

| Actor | Trusted for | Not trusted for |
|---|---|---|
| Owner (admin rule, e.g. passkey) | everything; can uninstall the policy | — |
| Agent (key on the agent rule) | proposing payments | anything else; assume it can be prompt-injected or its key stolen |
| Guardian | vetoing in time | moving funds (it has no rule on the account) |
| Anyone else | nothing | — |

## Threats

| # | Threat | Mitigation | Test |
|---|---|---|---|
| T1 | A tricked agent sends a large amount at once | `enforce` refuses any transfer above `threshold` without a matured entry | yes |
| T2 | The agent proposes and executes before the guardian can react | execution only at or after `unlock`; `delay_ledgers` has a minimum at install | yes |
| T3 | The agent cancels the guardian's veto, or re-uses a cancelled id | `cancel` deletes the entry; ids are never reused (monotonic counter) | yes |
| T4 | One matured approval used twice | `enforce` consumes the entry on first use | yes |
| T5 | Approval for amount X used for a different recipient or a larger amount | the match is exact on `to` and `amount` | yes |
| T6 | The agent changes the threshold, delay or guardian | parameter setters require the smart account's auth (admin rule), never the agent | yes |
| T7 | The guardian (or a stolen guardian key) steals funds | the guardian has no rule on the account and the policy has no transfer path | by design |
| T8 | The guardian key is lost | the owner can still uninstall or reinstall the policy with a new guardian | documented |
| T9 | Splitting a large payment into many small ones | out of scope for this policy: install OpenZeppelin's `spending_limit` on the same rule (shown in the demo). It needs a signer, so a keyless rule uses Veto Window's own budget instead (T22) | demo |
| T10 | The agent's key is also on a `Default` rule without this policy | known OpenZeppelin pitfall: documented, and the demo script refuses that setup | documented |
| T11 | Calls other than `transfer` (`approve`, `transfer_from`, other functions) | `enforce` admits only `transfer(from = account, to, amount > 0)`; everything else panics | yes |
| T12 | Spam of proposals fills storage | at most N open proposals per account and rule | yes |
| T13 | An old matured approval used much later, when circumstances changed | it lapses after `expiry_ledgers` | yes |
| T14 | One account's proposals used by another account sharing the policy | storage keys include the account and the rule id | yes |
| T15 | The pending entry's storage expires (Soroban TTL) and something odd happens | entries live in persistent storage with a TTL bump past their expiry; a missing entry always means refused | yes |
| T16 | One guardian is asleep, offline or lost its key | up to 5 guardians; any one of them can veto; none of them can propose, approve or change anything; the list is validated (non-empty, distinct, never the agent) | yes |
| T17 | A fast-track path becomes a bypass | only the smart account itself (its admin rule) can `approve`; the agent rule is scoped to the token contract, so the agent cannot authorize a call to the policy; fast-track never extends the expiry and the payment is still single-use and exact | yes |
| T18 | A very large payment gets the same short wait as a medium one | optional delay tiers: amounts above each tier wait at least that tier's delay; tiers must increase and never be shorter than the base delay | yes |
| T21 | A leaked agent key on a rule meant to be keyless moves money directly | keyless mode: on a rule with no signers, every payment needs a matured, unvetoed proposal (small ones too) and can only go to the proposed recipient and amount; a rule that has signers but got no signature is still refused | yes (`keyless_*`, `rule_with_signers_still_needs_one`); testnet (`npm run keyless`) |
| T22 | Keyless rule, and no guardian is watching: a leaked agent key announces bad payments and nobody vetoes them | `set_limits` (owner only): a rolling budget and an allowlist inside Veto Window, checked when proposing (counting what was already paid) and again when paying, fast-tracked payments included. Open proposals reserve no budget, so a leaked key cannot use one to block the others. A keyless rule without them refuses everything. What can still leave: up to the budget, only to listed recipients | yes (`limits_*`, `proposals_that_no_longer_fit_the_budget_are_refused_at_once`, `open_proposals_reserve_no_budget`, `random_keyless_operations_respect_the_budget`, `keyless_rule_without_limits_refuses_everything`); testnet (`npm run keyless`) |
| T23 | The account has another rule that lets the agent's key pay, so the keyless rule is simply avoided (the caller picks the rule) | **not preventable by a policy**: it only sees its own rule. The account must be set up without such a rule. `npm run keyless` uses a separate account with two rules, reads them all back from the chain, and checks the agent's signature is refused on both | testnet (`npm run keyless`) |
| T24 | A leaked agent key is replaced, but its matured proposals could still be paid | `set_params` with a different agent deletes every open proposal | yes (`replacing_the_agent_deletes_its_open_proposals`) |
| T25 | The owner tightens the budget or the allowlist, and a proposal made under the old ones is still open | `set_limits` deletes every open proposal; what was already spent still counts | yes (`changing_the_limits_deletes_open_proposals`, `resetting_limits_does_not_forget_what_was_spent`) |
| T19 | The agent key leaks and the attacker drains the account with many small payments, or queues large ones faster than guardians can veto | `emergency_stop`: any guardian deletes every open proposal and freezes the rule, so even payments under the threshold are refused; only the account (admin rule) can `unfreeze`. Someone must trigger it: `watch.mjs` does so automatically on a burst of proposals or of small payments (off chain), and the owner then rotates the key on both the smart-account rule and Veto Window (`npm run attack` shows it on testnet). Payments made before the freeze are not undone; `spending_limit` caps them | yes (contract); drill on testnet |
| T20 | A malicious or careless guardian abuses its power | a guardian can only stop payments (veto, emergency stop), never make, speed up or redirect one; the worst it can do is freeze the agent, which the owner undoes with `unfreeze` and fixes by replacing the guardian with `set_params` | yes (by design) |
| T26 | The agent has one rule per asset, and only one of them is frozen | `emergency_stop` acts per rule, so the tools freeze every rule of the agent, the attacked one first. A guardian that calls the contract by hand must do the same | testnet (Try page, two assets) |
| T27 | An x402 facilitator that tolerates policy events accepts a payment that hides something | `PolicyAwareFacilitator` ignores only events emitted by a fixed list of policy contracts; the `transfer` event, its amount, its recipient and every other check of the official package stay | testnet (`npm run x402`) |
| T28 | An LLM with the payment tools is talked into a bad payment | the tools have no more power than the agent's key: limits, allowlist, wait and veto apply; no tool can veto, release or change rules, and the model never sees the key | testnet (MCP tools) |

## Out of scope (stated in the README)

- Not audited; testnet only.
- The guardian must actually watch the events. A local script (`watch.mjs`) or an open Try page watches; neither is an always-on service.
- Storage lifetime: the config, the open-proposal index and the frozen flag are kept alive past the longest possible proposal (max delay + max expiry); tested in `longest_proposal_outlives_nothing_it_depends_on` and `frozen_flag_outlives_the_longest_proposal`.
- No AI or TEE judging.
- Keyless mode removes the agent's power to pay, not the owner's: the admin key still controls the account.
- A leaked agent key can fill the 10 open-proposal slots until a guardian clears them or the owner replaces the key.

## Deliverable for the hackathon

- The policy contract in Rust with unit tests for the threats above.
- Deployed on Stellar testnet with a smart account, the agent rule (`spending_limit` + `recipient_guard` + `veto_window`) and a demo script:
  1. a small payment passes;
  2. a large one is refused;
  3. propose, guardian veto, refused;
  4. propose, wait, executed.
- A README with contract ids, transaction hashes and how to run it.
