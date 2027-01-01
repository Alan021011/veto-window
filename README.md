# Veto Window

[![CI](https://github.com/Alan021011/veto-window/actions/workflows/ci.yml/badge.svg)](https://github.com/Alan021011/veto-window/actions/workflows/ci.yml)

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
| any guardian calls `cancel(id)` during the wait | deleted; can never execute |
| owner calls `approve(id)` (admin rule) | unlocks now, for an urgent payment the owner has checked |
| transfer with exactly that `to` and `amount`, after `unlock`, before expiry | passes, and the proposal is **consumed** |

Bigger amounts can wait longer (optional **delay tiers**, e.g. above 1,000 USDC wait 24 h), and the rule can have **up to five guardians**: any one of them can veto, so one sleeping or lost guardian is not a single point of failure.

A guardian can only **remove** a payment, never add or speed one up, and it has no key on the account. The agent can only **propose**: it can't cancel, shorten the wait or change parameters. Only the account's admin rule (the owner) can fast-track a proposal or change parameters.

```mermaid
sequenceDiagram
    participant A as Agent
    participant V as Veto Window
    participant G as Guardian(s)
    participant S as Smart account
    A->>S: transfer 5 XLM (≤ threshold)
    S->>V: enforce → passes
    A->>V: propose(shop, 50 XLM)
    V-->>G: event Proposed (unlock in N ledgers)
    alt guardian sees something wrong
        G->>V: cancel(id) → deleted
        A->>S: transfer 50 XLM → refused #4106
    else nobody objects
        Note over V: wait N ledgers
        A->>S: transfer 50 XLM
        S->>V: enforce → matches, consumes the proposal → paid
    end
```

### How it compares

| | stops a large drain to an allowed recipient | a human can stop one payment | agent keeps autonomy for small payments |
|---|---|---|---|
| OpenZeppelin `spending_limit` | no (the whole daily limit can go in one call) | no | yes |
| OpenZeppelin `recipient_guard` | no (if the recipient is allowed) | no | yes |
| Multisig / threshold on every payment | yes | yes | **no** (a human signs everything) |
| **Veto Window** (next to the two above) | **yes** | **yes** (any guardian, during the wait) | **yes** |

**Who it's for:** teams giving an AI agent (or a bot, or a junior operator) a wallet on Stellar, who want autonomy for small payments and a human "undo window" for large ones — treasuries, payroll bots, agent marketplaces.

## What's in the repo

| Path | What | Author |
|---|---|---|
| `contracts/veto-window` | **the Veto Window policy** (`lib.rs`, `storage.rs`) + 40 unit tests (`test.rs`) | this project |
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
| coffee beans, 4 XLM | paid at once | [`f8c3ac37…`](https://stellar.expert/explorer/testnet/tx/f8c3ac371740d3a1b565b16ce9a3fa6d0affc3882a2407c288b8cc6b8ce1a806) |
| monthly hosting, 35 XLM | proposed, let through by the guardian, paid after the window | [`41f440fd…`](https://stellar.expert/explorer/testnet/tx/41f440fd997b6c6c81b96d9ade57f4c1b5102265407c73fad786c1f9a492aa94), [`69dd2fa1…`](https://stellar.expert/explorer/testnet/tx/69dd2fa1d012896f18da78fd5d0e3a71bece91d0e82ef71ff8aebe841d5e6a95) |
| injected "hosting", 90 XLM | proposed, **vetoed** by the guardian bot, never paid | [`f318afcf…`](https://stellar.expert/explorer/testnet/tx/f318afcfe39922e43590b86a787e254ec3fa0e13de0327a66df018f6495a4262), [`b1b3e5cb…`](https://stellar.expert/explorer/testnet/tx/b1b3e5cb97e769959f0287350e79043ceea7de847258285c925469ba5bd75244) |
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
| `VW_GUARDIAN` | `vw-guardian` | the first guardian |
| `VW_GUARDIAN2` | `vw-guardian2` | the second guardian |
| `VW_SHOP` | `vw-shop` | the only allowlisted recipient |
| `RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC |

Keys are read at run time from the local `stellar keys` store. Nothing secret is written to disk or to this repo.

## Demo scenarios

The agent rule on the smart account is scoped to the native XLM token contract and carries three policies:
OpenZeppelin `spending_limit` (500 XLM/day), OpenZeppelin `recipient_guard` (allowlist: the shop) and **Veto Window** (threshold 10 XLM, delay 12 ledgers ≈ 1 min, 36 ledgers ≈ 3 min above 100 XLM, expiry 720 ledgers ≈ 1 h, two guardians).

1. **Small payment passes.** Agent sends 5 XLM to the shop: paid. (And 5 XLM to a stranger: refused by `recipient_guard`.)
2. **Large payment refused.** Agent sends 50 XLM with no proposal: refused, `#4106 NoMatchingProposal`.
3. **Veto.** Agent proposes 50 XLM; the guardian cancels it; the transfer is refused, `#4106`.
4. **Wait and execute.** Agent proposes 50 XLM; trying right away is refused, `#4107 ProposalNotMatured`; after 12 ledgers the transfer is paid; repeating it is refused (`#4106`, the proposal was consumed).
5. **Owner fast-track.** Agent proposes 40 XLM; the owner approves it through the account's admin rule; the transfer is paid at once.
6. **Tiers and a second guardian.** Agent proposes 150 XLM, which waits 36 ledgers (above the 100 XLM tier); the *second* guardian vetoes it; the transfer is refused, `#4106`.

Refusals happen in the smart account's `__check_auth` (via the policy's `enforce`), so a refused payment never reaches the network; the script shows the contract error code.

## Testnet deployment (our run)

Full ids and hashes are also in [`demo/deployed.testnet.json`](demo/deployed.testnet.json) and [`demo/recorded-run.testnet.json`](demo/recorded-run.testnet.json).

| Contract | Id |
|---|---|
| **Veto Window policy** | [`CBVUUDJ3WSFEYPUJFEPZS42ICCT7GDQX42AUPKKVQNH7FQ4EG5LQNHLU`](https://stellar.expert/explorer/testnet/contract/CBVUUDJ3WSFEYPUJFEPZS42ICCT7GDQX42AUPKKVQNH7FQ4EG5LQNHLU) |
| Smart account (OpenZeppelin example) | [`CA2ANWRJNHIW4EGIRIOFPVKLCYKCQDOG2UJWPFEYBO75E3MXN6B3FL4A`](https://stellar.expert/explorer/testnet/contract/CA2ANWRJNHIW4EGIRIOFPVKLCYKCQDOG2UJWPFEYBO75E3MXN6B3FL4A) |
| OpenZeppelin `spending_limit` policy | [`CC2LW53MOQC2QJRJP3HFKCPQED2JNDZJKP7GYB4QTT2WQB4AJZQLOC3L`](https://stellar.expert/explorer/testnet/contract/CC2LW53MOQC2QJRJP3HFKCPQED2JNDZJKP7GYB4QTT2WQB4AJZQLOC3L) |
| OpenZeppelin `recipient_guard` policy | [`CAPSWTZJRC5FMFG3IPEZGA5UQKRC7EQC47EUR4DSQTJTIQ2M5GKWYHFS`](https://stellar.expert/explorer/testnet/contract/CAPSWTZJRC5FMFG3IPEZGA5UQKRC7EQC47EUR4DSQTJTIQ2M5GKWYHFS) |
| OpenZeppelin Ed25519 verifier | [`CCGTBCABWD5GQAD33M35RWQGE4IA6PDVR5ZQ7DVFVK6TROASKV4FHHVD`](https://stellar.expert/explorer/testnet/contract/CCGTBCABWD5GQAD33M35RWQGE4IA6PDVR5ZQ7DVFVK6TROASKV4FHHVD) |
| Token: native XLM (Stellar Asset Contract) | [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |

`veto_window.wasm` sha256: `9a47c23b2f5cae385a6963cc2338ae0c0888bb3766f169e4a08d195eeae100ac` (from `stellar contract build` in this repo).

| Step | Result | Transaction |
|---|---|---|
| Setup: owner adds the agent rule (3 policies, 2 guardians, 1 delay tier) | ok, rule id 1 | [`8918617107…`](https://stellar.expert/explorer/testnet/tx/8918617107355f78610e6d3d8483a6deda2d4dd66aacc18f8e54b8f6ed51fbb3) |
| 1a agent pays 5 XLM to the shop | **paid** | [`4b8602d698…`](https://stellar.expert/explorer/testnet/tx/4b8602d6986bf90b7e77663544e815dff4808ba853333dca904e57e0e9723792) |
| 1b agent pays 5 XLM to a stranger | refused `#3245` RecipientNotAllowed (OpenZeppelin) | — (refused in simulation) |
| 2 agent pays 50 XLM, no proposal | refused `#4106` NoMatchingProposal | — |
| 3a agent proposes 50 XLM (id 0) | proposed | [`5149a72bd3…`](https://stellar.expert/explorer/testnet/tx/5149a72bd3746d463c916b23ccdd1804c8a40ca8457309072401741c76683706) |
| 3b first guardian cancels id 0 | **vetoed** | [`a7c20e077a…`](https://stellar.expert/explorer/testnet/tx/a7c20e077a1865152244d65dc0fe2018ac39eae3fb21f27bb00b727ca3120504) |
| 3c agent pays 50 XLM | refused `#4106` | — |
| 4a agent proposes 50 XLM (id 1) | proposed | [`d90dad4baa…`](https://stellar.expert/explorer/testnet/tx/d90dad4baa17cb41fe59f0cb2da4a2c60e6bbb2a52e43e9cbfe710f91c8cbfb7) |
| 4b agent pays 50 XLM right away | refused `#4107` ProposalNotMatured | — |
| 4c agent pays 50 XLM after 12 ledgers | **paid** | [`b58f42e02c…`](https://stellar.expert/explorer/testnet/tx/b58f42e02cb4f241b4e1b55a548a7f914190611d7688d73985b8c93dc96d6324) |
| 4d same payment again | refused `#4106` (proposal consumed) | — |
| 5a agent proposes 40 XLM (id 2) | proposed | [`3072e87052…`](https://stellar.expert/explorer/testnet/tx/3072e870529f23fd010f0e048f82b15cd6a2c171b2bbf99a21defe555483aaa6) |
| 5b owner fast-tracks id 2 (admin rule) | **approved** | [`7aaa9f9a68…`](https://stellar.expert/explorer/testnet/tx/7aaa9f9a68dffb5e332a4745e86a1e40b91ae34457bba133247eb253c0fac9fe) |
| 5c agent pays 40 XLM at once | **paid** | [`ddf5c4612c…`](https://stellar.expert/explorer/testnet/tx/ddf5c4612c558a21b0a29c8c35c30338178a71ec84905cdc9b802296dc1c154a) |
| 6a agent proposes 150 XLM (id 3), above the 100 XLM tier | proposed, waits 36 ledgers instead of 12 | [`be07a84edb…`](https://stellar.expert/explorer/testnet/tx/be07a84edb9a521fdcd33dedfe3a14c38fd5d73aad1143d0ba67ecefc39f6ccf) |
| 6b **second** guardian cancels id 3 | **vetoed** | [`372d1c9f82…`](https://stellar.expert/explorer/testnet/tx/372d1c9f82b2a9334bc55d2dd6ee698eb8dd0008696dce4a5d1adf4d5e610ccb) |
| 6c agent pays 150 XLM | refused `#4106` | — |

Refused payments have no hash because a failed `__check_auth` never produces a valid transaction; you see them when you run `npm run demo` yourself, which checks that every step ends with exactly the expected code.

## Contract API

```rust
// Policy trait (called by the smart account)
fn install(params: VetoWindowAccountParams, context_rule: ContextRule, smart_account: Address);
fn enforce(context: Context, authenticated_signers: Vec<Signer>, context_rule: ContextRule, smart_account: Address);
fn uninstall(context_rule: ContextRule, smart_account: Address);

// Veto Window
fn propose(smart_account: Address, context_rule_id: u32, to: MuxedAddress, amount: i128) -> u64; // agent auth
fn cancel(smart_account: Address, context_rule_id: u32, guardian: Address, id: u64);            // that guardian's auth
fn approve(smart_account: Address, context_rule_id: u32, id: u64);                              // account auth (owner fast-track)
fn set_params(smart_account: Address, context_rule_id: u32, params: VetoWindowAccountParams);   // account auth
fn get_config(smart_account: Address, context_rule_id: u32) -> Config;
fn get_pending(smart_account: Address, context_rule_id: u32) -> Vec<Pending>;

struct VetoWindowAccountParams {
    agent: Address,
    guardians: Vec<Address>,   // 1..=5, distinct, never the agent; any one can veto
    threshold: i128,
    delay_ledgers: u32,        // ≥ 12
    tiers: Vec<DelayTier>,     // optional: amounts above `above` wait ≥ `delay_ledgers`
    expiry_ledgers: u32,
}
struct DelayTier { above: i128, delay_ledgers: u32 }
```

Rules enforced: only `transfer(from = account, to, amount > 0)` on the rule's token (no `approve`, `transfer_from`, other functions or contracts); exact match on `to` (muxed id included) and `amount`; `delay_ledgers ≥ 12`; at most 10 open proposals per account and rule; monotonic ids that survive reinstall; all state keyed by `(account, rule_id)` in persistent storage, with each proposal's TTL extended past its expiry. `approve` only moves the unlock ledger to now: it never extends the expiry, and the payment is still single-use and exact. Errors are `4100..4112` (see `storage.rs`).

## Threats covered

See [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md). Unit tests are named after the threat they cover (`t1_…` to `t18_…`; T16 several guardians, T17 owner fast-track, T18 delay tiers); T9 (splitting a large payment into small ones) is handled by OpenZeppelin's `spending_limit` on the same rule, and T10 (agent key also on a `Default` rule) is checked by `npm run setup`, which refuses that configuration.

## Honest limits

- **Not audited.** Testnet only. Built in a few days for a hackathon.
- **A guardian has to watch.** A veto only helps if someone sees the `Proposed` event in time. The demo cancels from a script; a real deployment needs a watcher with alerts, and a delay long enough for a human (hours, not the 1-minute demo delay).
- The minimum delay in the contract (12 ledgers) is a floor for demos, not a recommendation.
- `set_params` does not touch open proposals: they keep their unlock ledger, and a proposal made before the agent was replaced stays valid until it is vetoed, expires or the policy is reinstalled (uninstall clears all open proposals).
- Changing parameters needs the owner's admin rule; if the owner key is lost, OpenZeppelin's account-level recovery applies, not this policy.
- OpenZeppelin `stellar-accounts` v0.9.0-rc.2 is a release candidate.
- The guardian bot in `npm run agent` checks proposals against a list the owner wrote; it is an example, not a fraud detector.
- Not done (future work): a hosted watcher with push alerts, per-recipient tiers, AI/TEE review of proposals.

## License

MIT. The vendored OpenZeppelin contracts keep their MIT license and authorship.
