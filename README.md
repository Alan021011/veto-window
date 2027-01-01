# Veto Window

**A time-delay + guardian-veto policy for OpenZeppelin Stellar smart accounts.**
Small agent payments go through at once. Large ones must be announced first, wait in public, and a guardian can cancel them during the wait.

> Built for Stellar Hacks: Full Orbit. Testnet only, **not audited**.

## Why

AI agents are starting to hold keys to real money. If an agent is prompt-injected or its key leaks, whatever the key can sign is gone.

OpenZeppelin's `stellar-accounts` already gives a smart account a **spending limit**, a **recipient allowlist** (`recipient_guard`), **thresholds** and **social recovery**. What it doesn't have is a way to say *"this payment is big: let a human see it and stop it first."* A spending limit still lets the attacker drain the whole daily limit in one go, to an allowed recipient.

Veto Window fills that gap. It is a reusable `Policy` contract that sits **next to** OpenZeppelin's policies on the agent's context rule:

| Payment | What happens |
|---|---|
| `amount ≤ threshold` | passes at once (still counted by `spending_limit`, still checked by `recipient_guard`) |
| `amount > threshold`, no proposal | **refused** |
| agent calls `propose(to, amount)` | stored with `unlock = now + delay`; event `Proposed` emitted for the guardian |
| guardian calls `cancel(id)` during the wait | deleted; can never execute |
| transfer with exactly that `to` and `amount`, after `unlock`, before expiry | passes, and the proposal is **consumed** |

The guardian can only **remove** a payment, never add or speed one up, and it has no key on the account. The agent can only **propose**: it can't cancel, shorten the wait or change parameters. Only the account's admin rule (the owner) can.

**Who it's for:** teams giving an AI agent (or a bot, or a junior operator) a wallet on Stellar, who want autonomy for small payments and a human "undo window" for large ones — treasuries, payroll bots, agent marketplaces.

## What's in the repo

| Path | What | Author |
|---|---|---|
| `contracts/veto-window` | **the Veto Window policy** (`lib.rs`, `storage.rs`) + 33 unit tests (`test.rs`) | this project |
| `demo/` | Node scripts: deploy everything on testnet (`setup`), run the scenarios (`demo`), guardian web panel (`panel`), example agent (`agent`) | this project |
| `docs/THREAT_MODEL.md` | design and threats T1–T15 | this project |
| `contracts/account`, `ed25519-verifier`, `spending-limit-policy`, `recipient-guard-policy` | **unmodified copies** of OpenZeppelin's `examples/multisig-smart-account` contracts (MIT, tag `v0.9.0-rc.2`), vendored so everything builds from one repo | OpenZeppelin |

The policy depends on `stellar-accounts` from OpenZeppelin/stellar-contracts **v0.9.0-rc.2** (the first tag with `recipient_guard`; it uses `soroban-sdk` 30).

## How to run

Requirements: Rust with the `wasm32v1-none` target, **Stellar CLI ≥ 30.0.0**, Node ≥ 20.

```bash
git clone https://github.com/Alan021011/veto-window.git && cd veto-window

# 1. Build all contracts (must be `stellar contract build`: soroban-sdk 30 refuses plain cargo builds)
stellar contract build

# 2. Unit tests (T1..T15)
STELLAR_CLI_VERSION=30.0.1 cargo test -p veto-window        # PowerShell: $env:STELLAR_CLI_VERSION="30.0.1"; cargo test -p veto-window

# 3. Deploy a fresh setup on testnet (creates + funds 4 testnet identities with friendbot if missing)
cd demo
npm install
npm run setup

# 4. Run the scenarios (~2 minutes, most of it the 1-minute veto window)
npm run demo

# 5. Optional: the guardian panel, a local web page to try it by hand
npm run panel          # then open http://localhost:8787

# 6. Optional: an example agent paying invoices, one of them prompt-injected
npm run agent
```

### Example agent

`npm run agent` plays an agent paying four invoices with one tool, `payPolicyAware(to, amount)`: it pays directly up to the threshold and proposes anything larger. One invoice was "edited" by a prompt injection (same shop, 90 XLM instead of 35) and one points to a new recipient. A guardian bot vetoes every proposal the owner did not expect. Our run:

| Invoice | What happened | Transaction |
|---|---|---|
| coffee beans, 4 XLM | paid at once | [`478c532c…`](https://stellar.expert/explorer/testnet/tx/478c532cfe23dd2257b3b8954d15f467804b1f20fd140277ef90d350af220e48) |
| monthly hosting, 35 XLM | proposed, let through by the guardian, paid after the window | [`82b55755…`](https://stellar.expert/explorer/testnet/tx/82b55755f0c7cb8acbd82432e89270225a5c86c5d05d4866cc4645d66643702a), [`fbf8fc18…`](https://stellar.expert/explorer/testnet/tx/fbf8fc18a6b3f477256cc4e2e3fd55cc78707b2469a3b8726f827845b2f051b5) |
| injected "hosting", 90 XLM | proposed, **vetoed** by the guardian bot, never paid | [`1fbd4821…`](https://stellar.expert/explorer/testnet/tx/1fbd48217d9d17ab19cdaefae279b7e6d87e10ddfc8395eaf7d21ec10be93e19), [`21409472…`](https://stellar.expert/explorer/testnet/tx/21409472720ebf17ac53893a774740b8489a0f6280c99456d397a34bd6aa34eb) |
| new supplier, 6 XLM | refused `#3245` by OpenZeppelin `recipient_guard` | — |

The agent logic is plain code on purpose (anyone can run it without an LLM API key); an LLM agent would call the same `payPolicyAware` tool.

### Guardian panel

`npm run panel` starts a small local server (127.0.0.1 only) with a page that watches the policy live: pending large payments with their veto-window countdown, a **Veto** button for the guardian, and buttons to act as the agent (pay, propose, execute). Every action links to its transaction on stellar.expert, and refusals show the contract error.

![Guardian panel: a 50 XLM proposal inside its veto window, and an early payment attempt refused with #4107](docs/panel.jpg)

### Environment variables (all optional, no secrets)

| Var | Default | Meaning |
|---|---|---|
| `VW_OWNER` | `vw-owner` | `stellar keys` identity: smart-account admin, pays fees |
| `VW_AGENT` | `vw-agent` | the agent's key |
| `VW_GUARDIAN` | `vw-guardian` | the guardian |
| `VW_SHOP` | `vw-shop` | the only allowlisted recipient |
| `RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC |

Keys are read at run time from the local `stellar keys` store. Nothing secret is written to disk or to this repo.

## Demo scenarios

The agent rule on the smart account is scoped to the native XLM token contract and carries three policies:
OpenZeppelin `spending_limit` (200 XLM/day), OpenZeppelin `recipient_guard` (allowlist: the shop) and **Veto Window** (threshold 10 XLM, delay 12 ledgers ≈ 1 min, expiry 720 ledgers ≈ 1 h).

1. **Small payment passes.** Agent sends 5 XLM to the shop: paid. (And 5 XLM to a stranger: refused by `recipient_guard`.)
2. **Large payment refused.** Agent sends 50 XLM with no proposal: refused, `#4106 NoMatchingProposal`.
3. **Veto.** Agent proposes 50 XLM; the guardian cancels it; the transfer is refused, `#4106`.
4. **Wait and execute.** Agent proposes 50 XLM; trying right away is refused, `#4107 ProposalNotMatured`; after 12 ledgers the transfer is paid; repeating it is refused (`#4106`, the proposal was consumed).

Refusals happen in the smart account's `__check_auth` (via the policy's `enforce`), so a refused payment never reaches the network; the script shows the contract error code.

## Testnet deployment (our run)

Full ids and hashes are also in [`demo/deployed.testnet.json`](demo/deployed.testnet.json) and [`demo/recorded-run.testnet.json`](demo/recorded-run.testnet.json).

| Contract | Id |
|---|---|
| **Veto Window policy** | [`CBNI4RAETDV7PEJEOOH5J6J2ADTBXQHX5TY5LJGDKLMVG3IXHHU7VJSP`](https://stellar.expert/explorer/testnet/contract/CBNI4RAETDV7PEJEOOH5J6J2ADTBXQHX5TY5LJGDKLMVG3IXHHU7VJSP) |
| Smart account (OpenZeppelin example) | [`CBASROAXHLGQHS4VCPZH33DTYY6DTTQZDQMYWLAFHGLD2SVJC3GOQIFA`](https://stellar.expert/explorer/testnet/contract/CBASROAXHLGQHS4VCPZH33DTYY6DTTQZDQMYWLAFHGLD2SVJC3GOQIFA) |
| OpenZeppelin `spending_limit` policy | [`CBFY6UMQJRUXVWSSDUNHRICQHMCDGGLFXWR5A4DBDHURKSZTORNELKO5`](https://stellar.expert/explorer/testnet/contract/CBFY6UMQJRUXVWSSDUNHRICQHMCDGGLFXWR5A4DBDHURKSZTORNELKO5) |
| OpenZeppelin `recipient_guard` policy | [`CB6DCXJEGT5UWVOOYUMS3KSNUBNJYDXA736JK4JBYMWHMMFUAPJUVUEZ`](https://stellar.expert/explorer/testnet/contract/CB6DCXJEGT5UWVOOYUMS3KSNUBNJYDXA736JK4JBYMWHMMFUAPJUVUEZ) |
| OpenZeppelin Ed25519 verifier | [`CAAVLAFZXTG7HRJBPJTRVS2AVM2JNJFM65WVVJYNVKCQINAU64ZG2VZ6`](https://stellar.expert/explorer/testnet/contract/CAAVLAFZXTG7HRJBPJTRVS2AVM2JNJFM65WVVJYNVKCQINAU64ZG2VZ6) |
| Token: native XLM (Stellar Asset Contract) | [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |

`veto_window.wasm` sha256: `448e881e2737f838fa93107789a89b884bcbbd81916be412209ce3ac1e3b09ef` (from `stellar contract build` in this repo).

| Step | Result | Transaction |
|---|---|---|
| Setup: owner adds the agent rule (3 policies) | ok, rule id 1 | [`dcdf58422c…`](https://stellar.expert/explorer/testnet/tx/dcdf58422c761fe16a3d914ff92839d6b89a850d92b025a3e722b038f3f36654) |
| 1a agent pays 5 XLM to the shop | **paid** | [`e27014999d…`](https://stellar.expert/explorer/testnet/tx/e27014999da27aa637ed33fb4e056f6ffb00b85b72cb3ca6dc58fab25a2c5fa3) |
| 1b agent pays 5 XLM to a stranger | refused `#3245` RecipientNotAllowed (OpenZeppelin) | — (refused in simulation) |
| 2 agent pays 50 XLM, no proposal | refused `#4106` NoMatchingProposal | — |
| 3a agent proposes 50 XLM (id 0) | proposed | [`8508b35b8b…`](https://stellar.expert/explorer/testnet/tx/8508b35b8b2c4920ad4dd002883a435260b27444f095f770a6b0d56eefa3cbca) |
| 3b guardian cancels id 0 | **vetoed** | [`12bbdb53b9…`](https://stellar.expert/explorer/testnet/tx/12bbdb53b9df4dab91925f94ebe1a2180eb0d20157b1f19a42d0f17895779664) |
| 3c agent pays 50 XLM | refused `#4106` | — |
| 4a agent proposes 50 XLM (id 1) | proposed | [`27b1e4985f…`](https://stellar.expert/explorer/testnet/tx/27b1e4985f9a1a9ded9803bb7346d156865be718884f7e585fd50ee5628b5459) |
| 4b agent pays 50 XLM right away | refused `#4107` ProposalNotMatured | — |
| 4c agent pays 50 XLM after 12 ledgers | **paid** | [`848ffc65f4…`](https://stellar.expert/explorer/testnet/tx/848ffc65f427f8cfef9af045c4215bcee5d790af8fe533f4b0b234ed32f87ec9) |
| 4d same payment again | refused `#4106` (proposal consumed) | — |

Refused payments have no hash because a failed `__check_auth` never produces a valid transaction; you see them when you run `npm run demo` yourself, which checks that every step ends with exactly the expected code.

## Contract API

```rust
// Policy trait (called by the smart account)
fn install(params: VetoWindowAccountParams, context_rule: ContextRule, smart_account: Address);
fn enforce(context: Context, authenticated_signers: Vec<Signer>, context_rule: ContextRule, smart_account: Address);
fn uninstall(context_rule: ContextRule, smart_account: Address);

// Veto Window
fn propose(smart_account: Address, context_rule_id: u32, to: MuxedAddress, amount: i128) -> u64; // agent auth
fn cancel(smart_account: Address, context_rule_id: u32, id: u64);                               // guardian auth
fn set_params(smart_account: Address, context_rule_id: u32, params: VetoWindowAccountParams);   // account auth
fn get_config(smart_account: Address, context_rule_id: u32) -> Config;
fn get_pending(smart_account: Address, context_rule_id: u32) -> Vec<Pending>;

struct VetoWindowAccountParams { agent, guardian, threshold: i128, delay_ledgers: u32, expiry_ledgers: u32 }
```

Rules enforced: only `transfer(from = account, to, amount > 0)` on the rule's token (no `approve`, `transfer_from`, other functions or contracts); exact match on `to` (muxed id included) and `amount`; `delay_ledgers ≥ 12`; at most 10 open proposals per account and rule; monotonic ids that survive reinstall; all state keyed by `(account, rule_id)` in persistent storage, with each proposal's TTL extended past its expiry. Errors are `4100..4111` (see `storage.rs`).

## Threats covered

See [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md). Unit tests are named after the threat they cover (`t1_…` to `t15_…`); T9 (splitting a large payment into small ones) is handled by OpenZeppelin's `spending_limit` on the same rule, and T10 (agent key also on a `Default` rule) is checked by `npm run setup`, which refuses that configuration.

## Honest limits

- **Not audited.** Testnet only. Built in a few days for a hackathon.
- **The guardian has to watch.** A veto only helps if someone sees the `Proposed` event in time. The demo cancels from a script; a real deployment needs a watcher with alerts, and a delay long enough for a human (hours, not the 1-minute demo delay).
- The minimum delay in the contract (12 ledgers) is a floor for demos, not a recommendation.
- `set_params` does not touch open proposals: they keep their unlock ledger, and a proposal made before the agent was replaced stays valid until it is vetoed, expires or the policy is reinstalled (uninstall clears all open proposals).
- Changing parameters needs the owner's admin rule; if the owner key is lost, OpenZeppelin's account-level recovery applies, not this policy.
- OpenZeppelin `stellar-accounts` v0.9.0-rc.2 is a release candidate.
- Not done (future work): keyless agent accounts through NEAR Chain Signatures, AI/TEE review of proposals, a guardian dashboard.

## License

MIT. The vendored OpenZeppelin contracts keep their MIT license and authorship.
