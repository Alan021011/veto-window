//! Unit tests, one or more per threat in `docs/THREAT_MODEL.md` (T1..T15).
//! T9 (splitting) and T10 (agent key on a `Default` rule) are covered by the
//! testnet demo and the README, not by this policy.
extern crate std;

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract,
    testutils::{
        storage::Persistent as _, Address as _, Ledger, MockAuth, MockAuthInvoke,
        MuxedAddress as _,
    },
    vec,
    xdr::{ScErrorCode, ScErrorType},
    Address, Bytes, Env, Error, IntoVal, MuxedAddress, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

use crate::{
    storage::{self, VetoWindowStorageKey, MAX_GUARDIANS, MAX_MEMO_LEN, MAX_OPEN_PROPOSALS, MAX_RECIPIENTS, MAX_SPENDS, MAX_WINDOW_LEDGERS, MIN_DELAY_LEDGERS},
    DelayTier, Limits, VetoWindow, VetoWindowAccountParams, VetoWindowClient, VetoWindowError,
};

#[contract]
struct MockToken;

const RULE_ID: u32 = 1;
const THRESHOLD: i128 = 100;
const DELAY: u32 = 20;
const EXPIRY: u32 = 50;
const BIG: i128 = 1_000;
const WINDOW: u32 = 500;

struct F {
    e: Env,
    policy: Address,
    c: VetoWindowClient<'static>,
    account: Address,
    token: Address,
    rule: ContextRule,
    agent: Address,
    guardian: Address,
    shop: Address,
    mallory: Address,
}

fn err(code: VetoWindowError) -> Error {
    Error::from_contract_error(code as u32)
}

/// What a `try_*` call returns when a missing authorization fails it.
fn auth_error() -> Error {
    Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
}

fn rule_for(e: &Env, token: &Address, policy: &Address) -> ContextRule {
    ContextRule {
        id: RULE_ID,
        context_type: ContextRuleType::CallContract(token.clone()),
        name: String::from_str(e, "agent"),
        signers: vec![e, Signer::External(Address::generate(e), Bytes::from_array(e, &[7; 32]))],
        signer_ids: vec![e, 0],
        policies: vec![e, policy.clone()],
        policy_ids: vec![e, 0],
        valid_until: None,
    }
}

impl F {
    fn new() -> Self {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().with_mut(|l| l.sequence_number = 1_000);
        let policy = e.register(VetoWindow, ());
        let c = VetoWindowClient::new(&e, &policy);
        let token = e.register(MockToken, ());
        let rule = rule_for(&e, &token, &policy);
        F {
            account: Address::generate(&e),
            agent: Address::generate(&e),
            guardian: Address::generate(&e),
            shop: Address::generate(&e),
            mallory: Address::generate(&e),
            e,
            policy,
            c,
            token,
            rule,
        }
    }

    fn params(&self) -> VetoWindowAccountParams {
        VetoWindowAccountParams {
            agent: self.agent.clone(),
            guardians: vec![&self.e, self.guardian.clone()],
            threshold: THRESHOLD,
            delay_ledgers: DELAY,
            tiers: Vec::new(&self.e),
            expiry_ledgers: EXPIRY,
        }
    }

    fn installed() -> Self {
        let f = Self::new();
        f.c.install(&f.params(), &f.rule, &f.account);
        f
    }

    fn call(&self, fn_name: &str, args: Vec<Val>) -> Context {
        Context::Contract(ContractContext {
            contract: self.token.clone(),
            fn_name: Symbol::new(&self.e, fn_name),
            args,
        })
    }

    fn transfer(&self, to: &Address, amount: i128) -> Context {
        let to = MuxedAddress::from(to);
        self.call("transfer", (self.account.clone(), to, amount).into_val(&self.e))
    }

    /// Runs `enforce` for `transfer(account, to, amount)` on the agent rule.
    fn pay(&self, to: &Address, amount: i128) -> Result<(), Error> {
        let ctx = self.transfer(to, amount);
        match self.c.try_enforce(&ctx, &self.rule.signers, &self.rule, &self.account) {
            Ok(_) => Ok(()),
            Err(Ok(e)) => Err(e),
            Err(Err(e)) => panic!("invoke error {e:?}"),
        }
    }

    fn propose(&self, to: &Address, amount: i128) -> u64 {
        self.c.propose(&self.account, &RULE_ID, &MuxedAddress::from(to), &amount, &self.memo())
    }

    fn memo(&self) -> String {
        String::from_str(&self.e, "invoice 42, hosting")
    }

    fn advance(&self, ledgers: u32) {
        self.e.ledger().with_mut(|l| l.sequence_number += ledgers);
    }

    fn now(&self) -> u32 {
        self.e.ledger().sequence()
    }

    /// Only `signer` authorizes exactly `fn_name(args)` on the policy.
    fn only_auth(&self, signer: &Address, fn_name: &str, args: Vec<Val>) {
        self.e.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke { contract: &self.policy, fn_name, args, sub_invokes: &[] },
        }]);
    }
}

// ---------- happy paths ----------

#[test]
fn small_payment_passes() {
    let f = F::installed();
    assert_eq!(f.pay(&f.shop, THRESHOLD), Ok(()));
    assert_eq!(f.pay(&f.shop, 1), Ok(()));
}

#[test]
fn matured_proposal_executes() {
    let f = F::installed();
    let id = f.propose(&f.shop, BIG);
    assert_eq!(id, 0);
    let p = f.c.get_pending(&f.account, &RULE_ID).get(0).unwrap();
    assert_eq!(p.unlock_ledger, f.now() + DELAY);
    assert_eq!(p.expiry_ledger, f.now() + DELAY + EXPIRY);
    f.advance(DELAY);
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 0);
}

#[test]
fn not_installed_is_refused() {
    let f = F::new();
    assert_eq!(f.pay(&f.shop, 1), Err(err(VetoWindowError::NotInstalled)));
}

// ---------- T1: large payment at once ----------

#[test]
fn t1_large_payment_without_proposal_is_refused() {
    let f = F::installed();
    assert_eq!(f.pay(&f.shop, THRESHOLD + 1), Err(err(VetoWindowError::NoMatchingProposal)));
    assert_eq!(f.pay(&f.shop, i128::MAX), Err(err(VetoWindowError::NoMatchingProposal)));
}

// ---------- T2: execute before the guardian can react ----------

#[test]
fn t2_proposal_cannot_execute_before_unlock() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::ProposalNotMatured)));
    f.advance(DELAY - 1);
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::ProposalNotMatured)));
    f.advance(1);
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
}

#[test]
fn t2_install_rejects_delay_below_minimum() {
    let f = F::new();
    let mut p = f.params();
    p.delay_ledgers = MIN_DELAY_LEDGERS - 1;
    assert_eq!(
        f.c.try_install(&p, &f.rule, &f.account),
        Err(Ok(err(VetoWindowError::InvalidParams)))
    );
    p.delay_ledgers = MIN_DELAY_LEDGERS;
    f.c.install(&p, &f.rule, &f.account);
}

#[test]
fn t2_set_params_rejects_delay_below_minimum() {
    let f = F::installed();
    let mut p = f.params();
    p.delay_ledgers = 0;
    assert_eq!(
        f.c.try_set_params(&f.account, &RULE_ID, &p),
        Err(Ok(err(VetoWindowError::InvalidParams)))
    );
}

#[test]
fn t2_shorter_delay_does_not_speed_up_open_proposals() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    let mut p = f.params();
    p.delay_ledgers = MIN_DELAY_LEDGERS;
    f.c.set_params(&f.account, &RULE_ID, &p);
    f.advance(MIN_DELAY_LEDGERS);
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::ProposalNotMatured)));
}

// ---------- T3: undo a veto / reuse a cancelled id ----------

#[test]
fn t3_cancelled_proposal_never_executes() {
    let f = F::installed();
    let id = f.propose(&f.shop, BIG);
    f.c.cancel(&f.account, &RULE_ID, &f.guardian, &id);
    f.advance(DELAY);
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
    assert_eq!(
        f.c.try_cancel(&f.account, &RULE_ID, &f.guardian, &id),
        Err(Ok(err(VetoWindowError::ProposalNotFound)))
    );
}

#[test]
fn t3_ids_are_monotonic_even_across_reinstall() {
    let f = F::installed();
    assert_eq!(f.propose(&f.shop, BIG), 0);
    f.c.cancel(&f.account, &RULE_ID, &f.guardian, &0);
    assert_eq!(f.propose(&f.shop, BIG), 1);
    f.c.uninstall(&f.rule, &f.account);
    f.c.install(&f.params(), &f.rule, &f.account);
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 0);
    assert_eq!(f.propose(&f.shop, BIG), 2);
}

#[test]
fn t3_agent_cannot_cancel() {
    let f = F::installed();
    let id = f.propose(&f.shop, BIG);
    // Naming itself as guardian: not one.
    f.only_auth(&f.agent, "cancel", (f.account.clone(), RULE_ID, f.agent.clone(), id).into_val(&f.e));
    assert_eq!(
        f.c.try_cancel(&f.account, &RULE_ID, &f.agent, &id),
        Err(Ok(err(VetoWindowError::NotGuardian)))
    );
    // Naming the real guardian without its signature: auth fails.
    f.only_auth(&f.agent, "cancel", (f.account.clone(), RULE_ID, f.guardian.clone(), id).into_val(&f.e));
    assert_eq!(f.c.try_cancel(&f.account, &RULE_ID, &f.guardian, &id), Err(Ok(auth_error())));
}

// ---------- T4: one approval used twice ----------

#[test]
fn t4_proposal_is_consumed_on_first_use() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
}

#[test]
fn t4_two_equal_proposals_allow_exactly_two_payments() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
}

// ---------- T5: approval reused for another recipient / amount ----------

#[test]
fn t5_match_is_exact_on_recipient_and_amount() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    assert_eq!(f.pay(&f.mallory, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
    assert_eq!(f.pay(&f.shop, BIG + 1), Err(err(VetoWindowError::NoMatchingProposal)));
    assert_eq!(f.pay(&f.shop, BIG - 1), Err(err(VetoWindowError::NoMatchingProposal)));
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
}

#[test]
fn t5_muxed_id_is_part_of_the_recipient() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    let muxed = MuxedAddress::new(f.shop.clone(), 42);
    let ctx = f.call("transfer", (f.account.clone(), muxed, BIG).into_val(&f.e));
    assert_eq!(
        f.c.try_enforce(&ctx, &f.rule.signers, &f.rule, &f.account),
        Err(Ok(err(VetoWindowError::NoMatchingProposal)))
    );
}

// ---------- T6: agent changes the parameters ----------

#[test]
fn t6_only_the_account_can_change_params() {
    let f = F::installed();
    let mut p = f.params();
    p.threshold = i128::MAX;
    let args: Vec<Val> = (f.account.clone(), RULE_ID, p.clone()).into_val(&f.e);
    f.only_auth(&f.agent, "set_params", args.clone());
    assert_eq!(f.c.try_set_params(&f.account, &RULE_ID, &p), Err(Ok(auth_error())));
    f.only_auth(&f.guardian, "set_params", args.clone());
    assert_eq!(f.c.try_set_params(&f.account, &RULE_ID, &p), Err(Ok(auth_error())));

    f.only_auth(&f.account, "set_params", args);
    f.c.set_params(&f.account, &RULE_ID, &p);
    assert_eq!(f.c.get_config(&f.account, &RULE_ID).threshold, i128::MAX);
}

#[test]
fn t6_only_the_account_can_uninstall() {
    let f = F::installed();
    f.only_auth(&f.agent, "uninstall", (f.rule.clone(), f.account.clone()).into_val(&f.e));
    assert_eq!(f.c.try_uninstall(&f.rule, &f.account), Err(Ok(auth_error())));
}

#[test]
fn t6_agent_and_guardian_must_differ() {
    let f = F::new();
    let mut p = f.params();
    p.guardians = vec![&f.e, p.agent.clone()];
    assert_eq!(
        f.c.try_install(&p, &f.rule, &f.account),
        Err(Ok(err(VetoWindowError::InvalidParams)))
    );
}

// ---------- T7: guardian (or a stranger) moves funds ----------

#[test]
fn t7_guardian_cannot_propose() {
    let f = F::installed();
    let to = MuxedAddress::from(&f.guardian);
    let args: Vec<Val> = (f.account.clone(), RULE_ID, to.clone(), BIG, f.memo()).into_val(&f.e);
    f.only_auth(&f.guardian, "propose", args);
    assert_eq!(f.c.try_propose(&f.account, &RULE_ID, &to, &BIG, &f.memo()), Err(Ok(auth_error())));
}

#[test]
fn t7_stranger_cannot_propose_or_cancel() {
    let f = F::installed();
    let id = f.propose(&f.shop, BIG);
    let to = MuxedAddress::from(&f.mallory);
    let args: Vec<Val> = (f.account.clone(), RULE_ID, to.clone(), BIG, f.memo()).into_val(&f.e);
    f.only_auth(&f.mallory, "propose", args);
    assert_eq!(f.c.try_propose(&f.account, &RULE_ID, &to, &BIG, &f.memo()), Err(Ok(auth_error())));
    f.only_auth(&f.mallory, "cancel", (f.account.clone(), RULE_ID, f.mallory.clone(), id).into_val(&f.e));
    assert_eq!(
        f.c.try_cancel(&f.account, &RULE_ID, &f.mallory, &id),
        Err(Ok(err(VetoWindowError::NotGuardian)))
    );
}

// ---------- T8: guardian key lost -> owner sets a new guardian ----------

#[test]
fn t8_owner_can_replace_the_guardian() {
    let f = F::installed();
    let new_guardian = Address::generate(&f.e);
    let mut p = f.params();
    p.guardians = vec![&f.e, new_guardian.clone()];
    f.c.set_params(&f.account, &RULE_ID, &p);
    let id = f.propose(&f.shop, BIG);
    // The old (lost) guardian is out.
    assert_eq!(
        f.c.try_cancel(&f.account, &RULE_ID, &f.guardian, &id),
        Err(Ok(err(VetoWindowError::NotGuardian)))
    );
    let args: Vec<Val> = (f.account.clone(), RULE_ID, new_guardian.clone(), id).into_val(&f.e);
    f.only_auth(&new_guardian, "cancel", args);
    f.c.cancel(&f.account, &RULE_ID, &new_guardian, &id);
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 0);
}

// ---------- T11: calls other than a plain transfer ----------

#[test]
fn t11_only_plain_transfer_from_the_account_is_admitted() {
    let f = F::installed();
    let e = &f.e;
    let shop = MuxedAddress::from(&f.shop);
    let cases = [
        f.call("approve", (f.account.clone(), f.shop.clone(), 1_i128, 100_u32).into_val(e)),
        f.call(
            "transfer_from",
            (f.shop.clone(), f.account.clone(), f.shop.clone(), 1_i128).into_val(e),
        ),
        f.call("burn", (f.account.clone(), 1_i128).into_val(e)),
        f.call("transfer", (f.mallory.clone(), shop.clone(), 1_i128).into_val(e)),
        f.call("transfer", (f.account.clone(), shop.clone()).into_val(e)),
        f.call("transfer", (f.account.clone(), shop.clone(), 1_u32).into_val(e)),
        Context::Contract(ContractContext {
            contract: Address::generate(e),
            fn_name: Symbol::new(e, "transfer"),
            args: (f.account.clone(), shop.clone(), 1_i128).into_val(e),
        }),
    ];
    for ctx in cases.iter() {
        assert_eq!(
            f.c.try_enforce(ctx, &f.rule.signers, &f.rule, &f.account),
            Err(Ok(err(VetoWindowError::NotAllowed)))
        );
    }
    assert_eq!(f.pay(&f.shop, 0), Err(err(VetoWindowError::InvalidAmount)));
    assert_eq!(f.pay(&f.shop, -5), Err(err(VetoWindowError::InvalidAmount)));
}

#[test]
fn t11_no_authenticated_signer_is_refused() {
    let f = F::installed();
    let ctx = f.transfer(&f.shop, 1);
    assert_eq!(
        f.c.try_enforce(&ctx, &Vec::new(&f.e), &f.rule, &f.account),
        Err(Ok(err(VetoWindowError::NotAllowed)))
    );
}

#[test]
fn t11_enforce_requires_the_account_auth() {
    let f = F::installed();
    f.e.set_auths(&[]);
    let ctx = f.transfer(&f.shop, 1);
    assert_eq!(
        f.c.try_enforce(&ctx, &f.rule.signers, &f.rule, &f.account),
        Err(Ok(auth_error()))
    );
}

#[test]
fn t11_install_needs_a_call_contract_rule() {
    let f = F::new();
    let mut rule = f.rule.clone();
    rule.context_type = ContextRuleType::Default;
    assert_eq!(
        f.c.try_install(&f.params(), &rule, &f.account),
        Err(Ok(err(VetoWindowError::OnlyCallContractAllowed)))
    );
}

// ---------- T12: proposal spam ----------

#[test]
fn t12_open_proposals_are_capped_and_lapsed_ones_free_slots() {
    let f = F::installed();
    for _ in 0..MAX_OPEN_PROPOSALS {
        f.propose(&f.shop, BIG);
    }
    let to = MuxedAddress::from(&f.shop);
    assert_eq!(
        f.c.try_propose(&f.account, &RULE_ID, &to, &BIG, &f.memo()),
        Err(Ok(err(VetoWindowError::TooManyOpenProposals)))
    );
    f.advance(DELAY + EXPIRY + 1);
    f.propose(&f.shop, BIG);
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 1);
}

#[test]
fn t12_proposals_at_or_below_threshold_are_rejected() {
    let f = F::installed();
    let to = MuxedAddress::from(&f.shop);
    assert_eq!(
        f.c.try_propose(&f.account, &RULE_ID, &to, &THRESHOLD, &f.memo()),
        Err(Ok(err(VetoWindowError::BelowThreshold)))
    );
}

// ---------- T13: stale approval used much later ----------

#[test]
fn t13_proposal_is_usable_until_expiry_ledger_included() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.advance(DELAY + EXPIRY);
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
}

#[test]
fn t13_proposal_lapses_after_expiry() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.advance(DELAY + EXPIRY + 1);
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::ProposalExpired)));
}

// ---------- T14: another account (or rule) uses my proposal ----------

#[test]
fn t14_proposals_are_scoped_to_account_and_rule() {
    let f = F::installed();
    let other = Address::generate(&f.e);
    f.c.install(&f.params(), &f.rule, &other);
    let mut rule2 = f.rule.clone();
    rule2.id = RULE_ID + 1;
    f.c.install(&f.params(), &rule2, &f.account);

    f.propose(&f.shop, BIG);
    f.advance(DELAY);

    let ctx = f.call("transfer", (other.clone(), MuxedAddress::from(&f.shop), BIG).into_val(&f.e));
    assert_eq!(
        f.c.try_enforce(&ctx, &f.rule.signers, &f.rule, &other),
        Err(Ok(err(VetoWindowError::NoMatchingProposal)))
    );
    let ctx = f.transfer(&f.shop, BIG);
    assert_eq!(
        f.c.try_enforce(&ctx, &rule2.signers, &rule2, &f.account),
        Err(Ok(err(VetoWindowError::NoMatchingProposal)))
    );
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
}

#[test]
fn t14_cancel_is_scoped_to_account() {
    let f = F::installed();
    let other = Address::generate(&f.e);
    f.c.install(&f.params(), &f.rule, &other);
    let id = f.propose(&f.shop, BIG);
    assert_eq!(
        f.c.try_cancel(&other, &RULE_ID, &f.guardian, &id),
        Err(Ok(err(VetoWindowError::ProposalNotFound)))
    );
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 1);
}

// ---------- T15: storage TTL ----------

#[test]
fn t15_pending_entry_outlives_its_expiry() {
    let f = F::installed();
    let id = f.propose(&f.shop, BIG);
    let p = f.c.get_pending(&f.account, &RULE_ID).get(0).unwrap();
    let key = VetoWindowStorageKey::Pending(f.account.clone(), RULE_ID, id);
    let ttl = f.e.as_contract(&f.policy, || f.e.storage().persistent().get_ttl(&key));
    assert!(f.now() + ttl > p.expiry_ledger, "entry must live past its expiry");
}

#[test]
fn t15_missing_entry_means_refused() {
    let f = F::installed();
    let id = f.propose(&f.shop, BIG);
    f.advance(DELAY);
    let key = VetoWindowStorageKey::Pending(f.account.clone(), RULE_ID, id);
    f.e.as_contract(&f.policy, || f.e.storage().persistent().remove(&key));
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
}

// ---------- T16: several guardians ----------

#[test]
fn t16_any_guardian_can_veto() {
    let f = F::installed();
    let second = Address::generate(&f.e);
    let mut p = f.params();
    p.guardians = vec![&f.e, f.guardian.clone(), second.clone()];
    f.c.set_params(&f.account, &RULE_ID, &p);
    let a = f.propose(&f.shop, BIG);
    let b = f.propose(&f.shop, BIG);
    f.c.cancel(&f.account, &RULE_ID, &f.guardian, &a);
    f.c.cancel(&f.account, &RULE_ID, &second, &b);
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 0);
}

#[test]
fn t16_guardian_list_is_validated() {
    let f = F::new();
    let g = Address::generate(&f.e);
    let mut p = f.params();
    let bad = [
        Vec::new(&f.e),                                  // none
        vec![&f.e, g.clone(), g.clone()],                // duplicate
        vec![&f.e, g.clone(), f.agent.clone()],          // includes the agent
        Vec::from_iter(&f.e, (0..=MAX_GUARDIANS).map(|_| Address::generate(&f.e))), // too many
    ];
    for guardians in bad {
        p.guardians = guardians;
        assert_eq!(
            f.c.try_install(&p, &f.rule, &f.account),
            Err(Ok(err(VetoWindowError::InvalidParams)))
        );
    }
}

// ---------- T17: owner fast-track ----------

#[test]
fn t17_owner_can_fast_track_a_proposal() {
    let f = F::installed();
    let id = f.propose(&f.shop, BIG);
    let expiry = f.c.get_pending(&f.account, &RULE_ID).get(0).unwrap().expiry_ledger;
    f.only_auth(&f.account, "approve", (f.account.clone(), RULE_ID, id).into_val(&f.e));
    f.c.approve(&f.account, &RULE_ID, &id);
    let p = f.c.get_pending(&f.account, &RULE_ID).get(0).unwrap();
    assert_eq!(p.unlock_ledger, f.now());
    assert_eq!(p.expiry_ledger, expiry, "fast-track must not extend the expiry");
    f.e.mock_all_auths();
    assert_eq!(f.pay(&f.shop, BIG), Ok(()));
    // Still only once.
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
}

#[test]
fn t17_agent_and_guardian_cannot_fast_track() {
    let f = F::installed();
    let id = f.propose(&f.shop, BIG);
    let args: Vec<Val> = (f.account.clone(), RULE_ID, id).into_val(&f.e);
    f.only_auth(&f.agent, "approve", args.clone());
    assert_eq!(f.c.try_approve(&f.account, &RULE_ID, &id), Err(Ok(auth_error())));
    f.only_auth(&f.guardian, "approve", args);
    assert_eq!(f.c.try_approve(&f.account, &RULE_ID, &id), Err(Ok(auth_error())));
    f.e.mock_all_auths();
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::ProposalNotMatured)));
}

#[test]
fn t17_fast_track_needs_an_open_unexpired_proposal() {
    let f = F::installed();
    assert_eq!(
        f.c.try_approve(&f.account, &RULE_ID, &7),
        Err(Ok(err(VetoWindowError::ProposalNotFound)))
    );
    let id = f.propose(&f.shop, BIG);
    f.c.cancel(&f.account, &RULE_ID, &f.guardian, &id);
    assert_eq!(
        f.c.try_approve(&f.account, &RULE_ID, &id),
        Err(Ok(err(VetoWindowError::ProposalNotFound)))
    );
    let id = f.propose(&f.shop, BIG);
    f.advance(DELAY + EXPIRY + 1);
    assert_eq!(
        f.c.try_approve(&f.account, &RULE_ID, &id),
        Err(Ok(err(VetoWindowError::ProposalExpired)))
    );
}

// ---------- T18: delay tiers ----------

fn tiered(f: &F) -> VetoWindowAccountParams {
    let mut p = f.params();
    p.tiers = vec![
        &f.e,
        DelayTier { above: 500, delay_ledgers: DELAY * 2 },
        DelayTier { above: 5_000, delay_ledgers: DELAY * 10 },
    ];
    p
}

#[test]
fn t18_larger_amounts_wait_longer() {
    let f = F::new();
    f.c.install(&tiered(&f), &f.rule, &f.account);
    let now = f.now();
    f.propose(&f.shop, 500); // not above the first tier: base delay
    f.propose(&f.shop, 501);
    f.propose(&f.shop, 5_001);
    let unlocks: std::vec::Vec<u32> =
        f.c.get_pending(&f.account, &RULE_ID).iter().map(|p| p.unlock_ledger - now).collect();
    assert_eq!(unlocks, std::vec![DELAY, DELAY * 2, DELAY * 10]);

    f.advance(DELAY);
    assert_eq!(f.pay(&f.shop, 500), Ok(()));
    assert_eq!(f.pay(&f.shop, 501), Err(err(VetoWindowError::ProposalNotMatured)));
    f.advance(DELAY);
    assert_eq!(f.pay(&f.shop, 501), Ok(()));
}

#[test]
fn t18_tiers_are_validated() {
    let f = F::new();
    let cases = [
        // decreasing thresholds
        vec![&f.e, DelayTier { above: 500, delay_ledgers: DELAY * 2 }, DelayTier { above: 400, delay_ledgers: DELAY * 3 }],
        // a bigger amount with a shorter wait
        vec![&f.e, DelayTier { above: 500, delay_ledgers: DELAY * 3 }, DelayTier { above: 900, delay_ledgers: DELAY * 2 }],
        // shorter than the base delay
        vec![&f.e, DelayTier { above: 500, delay_ledgers: DELAY - 1 }],
        // below the threshold
        vec![&f.e, DelayTier { above: THRESHOLD - 1, delay_ledgers: DELAY * 2 }],
    ];
    for tiers in cases {
        let mut p = f.params();
        p.tiers = tiers;
        assert_eq!(
            f.c.try_install(&p, &f.rule, &f.account),
            Err(Ok(err(VetoWindowError::InvalidParams)))
        );
    }
    f.c.install(&tiered(&f), &f.rule, &f.account);
}

// ---------- T19: emergency stop ----------

#[test]
fn t19_guardian_emergency_stop_freezes_everything() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.propose(&f.shop, BIG * 2);
    f.advance(DELAY);
    assert_eq!(f.c.emergency_stop(&f.account, &RULE_ID, &f.guardian), 2);
    assert!(f.c.is_frozen(&f.account, &RULE_ID));
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 0);
    // Even small payments stop, and the agent cannot queue new ones.
    assert_eq!(f.pay(&f.shop, 1), Err(err(VetoWindowError::Frozen)));
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::Frozen)));
    assert_eq!(
        f.c.try_propose(&f.account, &RULE_ID, &MuxedAddress::from(&f.shop), &BIG, &f.memo()),
        Err(Ok(err(VetoWindowError::Frozen)))
    );
    // Only the account lifts it.
    f.c.unfreeze(&f.account, &RULE_ID);
    assert!(!f.c.is_frozen(&f.account, &RULE_ID));
    assert_eq!(f.pay(&f.shop, 1), Ok(()));
}

#[test]
fn t19_only_guardians_stop_and_only_the_account_unfreezes() {
    let f = F::installed();
    let stop = |who: &Address| -> Vec<Val> { (f.account.clone(), RULE_ID, who.clone()).into_val(&f.e) };
    f.only_auth(&f.agent, "emergency_stop", stop(&f.agent));
    assert_eq!(
        f.c.try_emergency_stop(&f.account, &RULE_ID, &f.agent),
        Err(Ok(err(VetoWindowError::NotGuardian)))
    );
    f.only_auth(&f.mallory, "emergency_stop", stop(&f.guardian));
    assert_eq!(f.c.try_emergency_stop(&f.account, &RULE_ID, &f.guardian), Err(Ok(auth_error())));

    f.e.mock_all_auths();
    f.c.emergency_stop(&f.account, &RULE_ID, &f.guardian);
    let args: Vec<Val> = (f.account.clone(), RULE_ID).into_val(&f.e);
    for who in [&f.agent, &f.guardian] {
        f.only_auth(who, "unfreeze", args.clone());
        assert_eq!(f.c.try_unfreeze(&f.account, &RULE_ID), Err(Ok(auth_error())));
    }
    f.e.mock_all_auths();
    assert!(f.c.is_frozen(&f.account, &RULE_ID));
}

#[test]
fn t19_uninstall_clears_the_freeze() {
    let f = F::installed();
    f.c.emergency_stop(&f.account, &RULE_ID, &f.guardian);
    f.c.uninstall(&f.rule, &f.account);
    f.c.install(&f.params(), &f.rule, &f.account);
    assert!(!f.c.is_frozen(&f.account, &RULE_ID));
}

// ---------- Model-based random test ----------
//
// Thousands of random operations (propose, cancel, approve, pay, wait,
// emergency stop, unfreeze) against a tiny reference model written from the
// spec. Every payment must get exactly the answer the model predicts, and
// the model's core property is checked too: an amount above the threshold is
// paid only by consuming a matured, unexpired, never-cancelled proposal with
// that exact recipient and amount.

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

#[derive(Clone, Debug)]
struct ModelProposal {
    id: u64,
    to: usize,
    amount: i128,
    unlock: u32,
    expiry: u32,
}

#[test]
fn random_operations_match_the_model() {
    const TIER_ABOVE: i128 = 1_500;
    const TIER_DELAY: u32 = DELAY * 3;
    // How often each outcome happened across all seeds: the test must reach
    // every branch, not pass vacuously.
    let mut seen = std::collections::BTreeMap::<&str, u32>::new();
    for seed in 1..=40u64 {
        let f = F::new();
        let mut p = f.params();
        p.tiers = vec![&f.e, DelayTier { above: TIER_ABOVE, delay_ledgers: TIER_DELAY }];
        f.c.install(&p, &f.rule, &f.account);

        let who = [f.shop.clone(), f.mallory.clone()];
        let amounts = [THRESHOLD / 2, THRESHOLD, THRESHOLD + 1, BIG, TIER_ABOVE + 1];
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        let mut open: std::vec::Vec<ModelProposal> = std::vec::Vec::new();
        let mut next_id = 0u64;
        let mut frozen = false;
        let mut big_paid = 0u32;
        let mut big_consumed = 0u32;

        for _ in 0..150 {
            let now = f.now();
            match rng.below(100) {
                0..=29 => {
                    let to = rng.below(2) as usize;
                    let amount = amounts[rng.below(amounts.len() as u64) as usize];
                    let got = f.c.try_propose(&f.account, &RULE_ID, &MuxedAddress::from(&who[to]), &amount, &f.memo());
                    if !frozen && amount > THRESHOLD {
                        open.retain(|m| m.expiry >= now); // the contract drops lapsed ones here
                    }
                    let want = if frozen {
                        Err(VetoWindowError::Frozen)
                    } else if amount <= THRESHOLD {
                        Err(VetoWindowError::BelowThreshold)
                    } else if open.len() as u32 >= MAX_OPEN_PROPOSALS {
                        Err(VetoWindowError::TooManyOpenProposals)
                    } else {
                        let delay = if amount > TIER_ABOVE { TIER_DELAY } else { DELAY };
                        open.push(ModelProposal { id: next_id, to, amount, unlock: now + delay, expiry: now + delay + EXPIRY });
                        next_id += 1;
                        Ok(next_id - 1)
                    };
                    match (got, want) {
                        (Ok(Ok(a)), Ok(b)) => assert_eq!(a, b, "seed {seed}"),
                        (Err(Ok(a)), Err(b)) => assert_eq!(a, err(b), "seed {seed}"),
                        (g, w) => panic!("seed {seed}: propose got {g:?}, model {w:?}"),
                    }
                }
                30..=59 => {
                    let to = rng.below(2) as usize;
                    let amount = amounts[rng.below(amounts.len() as u64) as usize];
                    let got = f.pay(&who[to], amount);
                    let want = if frozen {
                        Err(VetoWindowError::Frozen)
                    } else if amount <= THRESHOLD {
                        Ok(())
                    } else {
                        let same: std::vec::Vec<usize> = (0..open.len())
                            .filter(|&i| open[i].to == to && open[i].amount == amount)
                            .collect();
                        if let Some(&i) = same.iter().find(|&&i| now >= open[i].unlock && now <= open[i].expiry) {
                            let m = open.remove(i);
                            assert!(now >= m.unlock && now <= m.expiry);
                            big_consumed += 1;
                            Ok(())
                        } else if same.iter().any(|&i| now < open[i].unlock) {
                            Err(VetoWindowError::ProposalNotMatured)
                        } else if !same.is_empty() {
                            Err(VetoWindowError::ProposalExpired)
                        } else {
                            Err(VetoWindowError::NoMatchingProposal)
                        }
                    };
                    if got.is_ok() && amount > THRESHOLD {
                        big_paid += 1;
                    }
                    let label = match (&want, amount > THRESHOLD) {
                        (Ok(()), true) => "large paid",
                        (Ok(()), false) => "small paid",
                        (Err(VetoWindowError::Frozen), _) => "frozen",
                        (Err(VetoWindowError::ProposalNotMatured), _) => "not matured",
                        (Err(VetoWindowError::ProposalExpired), _) => "expired",
                        (Err(VetoWindowError::NoMatchingProposal), _) => "no match",
                        _ => "other",
                    };
                    *seen.entry(label).or_default() += 1;
                    assert_eq!(got, want.map_err(err), "seed {seed}: pay {amount} to #{to} at {now}");
                }
                60..=69 if !open.is_empty() => {
                    let m = open.remove(rng.below(open.len() as u64) as usize);
                    f.c.cancel(&f.account, &RULE_ID, &f.guardian, &m.id);
                }
                70..=74 if !open.is_empty() => {
                    let i = rng.below(open.len() as u64) as usize;
                    let got = f.c.try_approve(&f.account, &RULE_ID, &open[i].id);
                    if now > open[i].expiry {
                        assert_eq!(got, Err(Ok(err(VetoWindowError::ProposalExpired))), "seed {seed}");
                    } else {
                        assert!(got.is_ok(), "seed {seed}: approve {got:?}");
                        open[i].unlock = open[i].unlock.min(now);
                    }
                }
                75..=76 => {
                    f.c.emergency_stop(&f.account, &RULE_ID, &f.guardian);
                    open.clear();
                    frozen = true;
                }
                77..=82 => {
                    f.c.unfreeze(&f.account, &RULE_ID);
                    frozen = false;
                }
                _ => f.advance(rng.below(DELAY as u64 * 2) as u32),
            }
            let on_chain: std::vec::Vec<u64> = f.c.get_pending(&f.account, &RULE_ID).iter().map(|p| p.id).collect();
            for m in &open {
                if m.expiry >= f.now() {
                    assert!(on_chain.contains(&m.id), "seed {seed}: model has #{} open, contract doesn't", m.id);
                }
            }
        }
        assert_eq!(big_paid, big_consumed, "seed {seed}: a large payment ran without a proposal");
    }
    std::println!("random test outcomes: {seen:?}");
    for label in ["large paid", "small paid", "frozen", "not matured", "expired", "no match"] {
        assert!(seen.get(label).copied().unwrap_or(0) > 0, "never reached: {label}");
    }
}

// ---------- Proposal reasons ----------

#[test]
fn proposal_keeps_the_agents_reason() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).get(0).unwrap().memo, f.memo());
}

#[test]
fn proposal_reason_is_bounded() {
    let f = F::installed();
    let to = MuxedAddress::from(&f.shop);
    let ok = String::from_str(&f.e, &"x".repeat(MAX_MEMO_LEN as usize));
    let long = String::from_str(&f.e, &"x".repeat(MAX_MEMO_LEN as usize + 1));
    f.c.propose(&f.account, &RULE_ID, &to, &BIG, &ok);
    assert_eq!(
        f.c.try_propose(&f.account, &RULE_ID, &to, &BIG, &long),
        Err(Ok(err(VetoWindowError::MemoTooLong)))
    );
}

// ---------- storage lifetime ----------


#[test]
fn longest_proposal_outlives_nothing_it_depends_on() {
    // Max delay and max expiry: the index, config and frozen flag must still be
    // live when the proposal is paid near the end of its expiry window.
    let f = F::new();
    let mut p = f.params();
    p.delay_ledgers = storage::MAX_DELAY_LEDGERS;
    p.expiry_ledgers = storage::MAX_EXPIRY_LEDGERS;
    f.c.install(&p, &f.rule, &f.account);
    let id = f.propose(&f.shop, THRESHOLD + 1);
    let pending = f.c.get_pending(&f.account, &RULE_ID);
    assert_eq!(pending.get(0).unwrap().id, id);
    let last = pending.get(0).unwrap().expiry_ledger;
    f.e.as_contract(&f.policy, || {
        let st = f.e.storage().persistent();
        let left = last - f.now();
        assert!(st.get_ttl(&storage::VetoWindowStorageKey::Open(f.account.clone(), RULE_ID)) >= left);
        assert!(st.get_ttl(&storage::VetoWindowStorageKey::Config(f.account.clone(), RULE_ID)) >= left);
    });
    f.advance(last - f.now() - 1);
    assert_eq!(f.pay(&f.shop, THRESHOLD + 1), Ok(()));
}

#[test]
fn frozen_flag_outlives_the_longest_proposal() {
    let f = F::installed();
    f.c.emergency_stop(&f.account, &RULE_ID, &f.guardian);
    f.e.as_contract(&f.policy, || {
        let ttl = f.e.storage().persistent().get_ttl(&storage::VetoWindowStorageKey::Frozen(f.account.clone(), RULE_ID));
        assert!(ttl >= storage::MAX_DELAY_LEDGERS + storage::MAX_EXPIRY_LEDGERS);
    });
}

// ---------- keyless mode: a rule with no signers ----------

impl F {
    fn limits(&self) -> Limits {
        Limits { max_per_window: 3 * BIG, window_ledgers: WINDOW, recipients: vec![&self.e, self.shop.clone()] }
    }
    /// Installed, with the limits a keyless rule needs.
    fn keyless() -> Self {
        let f = Self::installed();
        f.c.set_limits(&f.account, &RULE_ID, &f.limits());
        f
    }
    fn try_propose(&self, to: &Address, amount: i128) -> Result<u64, Error> {
        match self.c.try_propose(&self.account, &RULE_ID, &MuxedAddress::from(to), &amount, &self.memo()) {
            Ok(id) => Ok(id.unwrap()),
            Err(Ok(e)) => Err(e),
            Err(Err(e)) => panic!("invoke error {e:?}"),
        }
    }
    /// Proposes, waits and pays with nobody's signature.
    fn propose_and_pay(&self, amount: i128) -> Result<(), Error> {
        self.try_propose(&self.shop, amount)?;
        self.advance(DELAY);
        self.pay_keyless(&self.shop, amount)
    }
    fn keyless_rule(&self) -> ContextRule {
        let mut r = self.rule.clone();
        r.signers = Vec::new(&self.e);
        r.signer_ids = Vec::new(&self.e);
        r
    }
    /// `enforce` on the keyless rule, with nobody's signature.
    fn pay_keyless(&self, to: &Address, amount: i128) -> Result<(), Error> {
        let ctx = self.transfer(to, amount);
        match self.c.try_enforce(&ctx, &Vec::new(&self.e), &self.keyless_rule(), &self.account) {
            Ok(_) => Ok(()),
            Err(Ok(e)) => Err(e),
            Err(Err(e)) => panic!("invoke error {e:?}"),
        }
    }
}

#[test]
fn keyless_small_payment_is_refused() {
    let f = F::keyless();
    assert_eq!(f.pay_keyless(&f.shop, 1), Err(err(VetoWindowError::NotAllowed)));
    assert_eq!(f.pay_keyless(&f.shop, THRESHOLD), Err(err(VetoWindowError::NotAllowed)));
}

#[test]
fn keyless_large_payment_needs_a_matured_proposal() {
    let f = F::keyless();
    assert_eq!(f.pay_keyless(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
    f.propose(&f.shop, BIG);
    assert_eq!(f.pay_keyless(&f.shop, BIG), Err(err(VetoWindowError::ProposalNotMatured)));
    f.advance(DELAY);
    assert_eq!(f.pay_keyless(&f.mallory, BIG), Err(err(VetoWindowError::RecipientNotAllowed)));
    assert_eq!(f.pay_keyless(&f.shop, BIG + 1), Err(err(VetoWindowError::NoMatchingProposal)));
    assert_eq!(f.pay_keyless(&f.shop, BIG), Ok(()));
    assert_eq!(f.pay_keyless(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
}

#[test]
fn keyless_vetoed_or_frozen_never_executes() {
    let f = F::keyless();
    let id = f.propose(&f.shop, BIG);
    f.c.cancel(&f.account, &RULE_ID, &f.guardian, &id);
    f.advance(DELAY);
    assert_eq!(f.pay_keyless(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    f.c.emergency_stop(&f.account, &RULE_ID, &f.guardian);
    assert_eq!(f.pay_keyless(&f.shop, BIG), Err(err(VetoWindowError::Frozen)));
}

#[test]
fn rule_with_signers_still_needs_one() {
    // Keyless mode is only for rules with no signers at all: a rule that has
    // signers but got no signature is still refused, even for a matured proposal.
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    let ctx = f.transfer(&f.shop, BIG);
    let r = f.c.try_enforce(&ctx, &Vec::new(&f.e), &f.rule, &f.account);
    assert_eq!(r.err().unwrap().ok(), Some(err(VetoWindowError::NotAllowed)));
}

#[test]
fn keyless_rule_without_limits_refuses_everything() {
    let f = F::installed();
    assert_eq!(f.propose_and_pay(BIG), Err(err(VetoWindowError::LimitsRequired)));
    f.c.set_limits(&f.account, &RULE_ID, &f.limits());
    assert_eq!(f.propose_and_pay(BIG), Ok(()));
}

#[test]
fn limits_cap_what_leaves_in_any_window() {
    let f = F::keyless();
    // Four fit one by one, and nobody vetoes any: only three can leave.
    for _ in 0..4 {
        f.propose(&f.shop, BIG);
    }
    f.advance(DELAY);
    let paid_at = f.now();
    for _ in 0..3 {
        assert_eq!(f.pay_keyless(&f.shop, BIG), Ok(()));
    }
    assert_eq!(f.pay_keyless(&f.shop, BIG), Err(err(VetoWindowError::LimitExceeded)));
    // Rolling: they leave the window exactly WINDOW ledgers later.
    f.advance(paid_at + WINDOW - 1 - f.now() - DELAY);
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    assert_eq!(f.now(), paid_at + WINDOW - 1);
    assert_eq!(f.pay_keyless(&f.shop, BIG), Err(err(VetoWindowError::LimitExceeded)));
    f.advance(1);
    assert_eq!(f.pay_keyless(&f.shop, BIG), Ok(()));
}

#[test]
fn proposals_that_no_longer_fit_the_budget_are_refused_at_once() {
    let f = F::keyless();
    for _ in 0..2 {
        assert_eq!(f.propose_and_pay(BIG), Ok(()));
    }
    let last = f.now();
    // Exactly what is left is accepted; one unit more is refused.
    assert!(f.try_propose(&f.shop, BIG).is_ok());
    assert_eq!(f.try_propose(&f.shop, BIG + 1), Err(err(VetoWindowError::LimitExceeded)));
    // A refused proposal takes no slot.
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 1);
    // It is accepted again once the spending lapses before the proposal does.
    let lapses = last + WINDOW - DELAY - EXPIRY;
    f.advance(lapses - 1 - f.now());
    assert_eq!(f.try_propose(&f.shop, 3 * BIG), Err(err(VetoWindowError::LimitExceeded)));
    f.advance(1);
    assert!(f.try_propose(&f.shop, 3 * BIG).is_ok());
    f.advance(DELAY + EXPIRY);
    assert_eq!(f.pay_keyless(&f.shop, 3 * BIG), Ok(()));
}

#[test]
fn open_proposals_reserve_no_budget() {
    // On purpose: otherwise one proposal by a leaked key would block the rest.
    let f = F::keyless();
    f.propose(&f.shop, 3 * BIG);
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    assert_eq!(f.pay_keyless(&f.shop, BIG), Ok(()));
    assert_eq!(f.pay_keyless(&f.shop, 3 * BIG), Err(err(VetoWindowError::LimitExceeded)));
}

#[test]
fn limits_refuse_unknown_recipients_and_oversized_proposals_early() {
    let f = F::keyless();
    let to = MuxedAddress::from(&f.mallory);
    assert_eq!(
        f.c.try_propose(&f.account, &RULE_ID, &to, &BIG, &f.memo()),
        Err(Ok(err(VetoWindowError::RecipientNotAllowed)))
    );
    let to = MuxedAddress::from(&f.shop);
    assert_eq!(
        f.c.try_propose(&f.account, &RULE_ID, &to, &(3 * BIG + 1), &f.memo()),
        Err(Ok(err(VetoWindowError::LimitExceeded)))
    );
}

#[test]
fn changing_the_limits_deletes_open_proposals() {
    let f = F::keyless();
    f.propose(&f.shop, BIG);
    let id = f.propose(&f.shop, BIG);
    f.advance(DELAY);
    let mut l = f.limits();
    l.max_per_window = 10 * BIG;
    f.c.set_limits(&f.account, &RULE_ID, &l);
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 0);
    assert_eq!(f.pay_keyless(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
    assert!(f.c.try_approve(&f.account, &RULE_ID, &id).is_err());
    // A rejected change deletes nothing.
    f.propose(&f.shop, BIG);
    l.max_per_window = 0;
    assert!(f.c.try_set_limits(&f.account, &RULE_ID, &l).is_err());
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 1);
}

#[test]
fn fast_track_does_not_skip_the_limits() {
    let f = F::keyless();
    let id = f.propose(&f.shop, 3 * BIG);
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    assert_eq!(f.pay_keyless(&f.shop, BIG), Ok(()));
    f.c.approve(&f.account, &RULE_ID, &id);
    assert_eq!(f.pay_keyless(&f.shop, 3 * BIG), Err(err(VetoWindowError::LimitExceeded)));
}

#[test]
fn resetting_limits_does_not_forget_what_was_spent() {
    let f = F::keyless();
    for _ in 0..3 {
        assert_eq!(f.propose_and_pay(BIG), Ok(()));
    }
    f.c.set_limits(&f.account, &RULE_ID, &f.limits());
    assert_eq!(f.propose_and_pay(BIG), Err(err(VetoWindowError::LimitExceeded)));
    // Widening the window counts payments the old window had let go.
    f.advance(WINDOW);
    let mut l = f.limits();
    l.window_ledgers = 10 * WINDOW;
    f.c.set_limits(&f.account, &RULE_ID, &l);
    assert_eq!(f.propose_and_pay(BIG), Err(err(VetoWindowError::LimitExceeded)));
}

#[test]
fn limits_also_bind_small_payments_on_a_normal_rule() {
    let f = F::keyless(); // limits set; paid below through the rule with a signer
    assert_eq!(f.pay(&f.mallory, 1), Err(err(VetoWindowError::RecipientNotAllowed)));
    for _ in 0..30 {
        assert_eq!(f.pay(&f.shop, THRESHOLD), Ok(()));
    }
    assert_eq!(f.pay(&f.shop, 1), Err(err(VetoWindowError::LimitExceeded)));
}

#[test]
fn limits_bound_the_number_of_payments_per_window() {
    let f = F::keyless();
    for _ in 0..MAX_SPENDS {
        assert_eq!(f.pay(&f.shop, 1), Ok(()));
    }
    assert_eq!(f.pay(&f.shop, 1), Err(err(VetoWindowError::LimitExceeded)));
    f.advance(WINDOW);
    assert_eq!(f.pay(&f.shop, 1), Ok(()));
}

#[test]
fn only_the_account_can_set_limits() {
    let f = F::installed();
    for who in [&f.agent, &f.guardian, &f.mallory] {
        f.only_auth(who, "set_limits", (f.account.clone(), RULE_ID, f.limits()).into_val(&f.e));
        assert_eq!(f.c.try_set_limits(&f.account, &RULE_ID, &f.limits()), Err(Ok(auth_error())));
    }
    f.only_auth(&f.account, "set_limits", (f.account.clone(), RULE_ID, f.limits()).into_val(&f.e));
    f.c.set_limits(&f.account, &RULE_ID, &f.limits());
    assert_eq!(f.c.get_limits(&f.account, &RULE_ID), Some(f.limits()));
}

#[test]
fn limits_are_validated() {
    let f = F::installed();
    let bad = |change: &dyn Fn(&mut Limits)| {
        let mut l = f.limits();
        change(&mut l);
        assert_eq!(
            f.c.try_set_limits(&f.account, &RULE_ID, &l),
            Err(Ok(err(VetoWindowError::InvalidParams)))
        );
    };
    bad(&|l| l.max_per_window = 0);
    bad(&|l| l.window_ledgers = 0);
    bad(&|l| l.window_ledgers = MAX_WINDOW_LEDGERS + 1);
    bad(&|l| l.recipients = Vec::new(&f.e));
    bad(&|l| l.recipients.push_back(f.shop.clone()));
    bad(&|l| {
        for _ in 0..MAX_RECIPIENTS {
            l.recipients.push_back(Address::generate(&f.e));
        }
    });
}

#[test]
fn replacing_the_agent_deletes_its_open_proposals() {
    let f = F::installed();
    f.propose(&f.shop, BIG);
    f.advance(DELAY);
    let mut p = f.params();
    p.agent = Address::generate(&f.e);
    f.c.set_params(&f.account, &RULE_ID, &p);
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 0);
    assert_eq!(f.pay(&f.shop, BIG), Err(err(VetoWindowError::NoMatchingProposal)));
    // Same agent, other parameters changed: proposals stay.
    f.propose(&f.shop, BIG);
    p.threshold = THRESHOLD + 1;
    f.c.set_params(&f.account, &RULE_ID, &p);
    assert_eq!(f.c.get_pending(&f.account, &RULE_ID).len(), 1);
}

/// Random proposals, payments, waits and limit changes on a keyless rule,
/// against a plain list of what was paid: no window ever holds more than the
/// budget, and a proposal is refused only if it could never have been paid.
#[test]
fn random_keyless_operations_respect_the_budget() {
    let mut seen = std::collections::BTreeMap::<&str, u32>::new();
    for seed in 1..=40u64 {
        let f = F::keyless();
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
        let mut max = 3 * BIG;
        let mut window = WINDOW;
        let mut paid: std::vec::Vec<(u32, i128)> = std::vec::Vec::new();
        // (amount, unlock, expiry)
        let mut open: std::vec::Vec<(i128, u32, u32)> = std::vec::Vec::new();
        let used = |paid: &[(u32, i128)], at: u32, window: u32| -> i128 {
            paid.iter().filter(|(l, _)| l + window > at).map(|(_, a)| a).sum()
        };
        for _ in 0..200 {
            let now = f.now();
            let amount = [THRESHOLD + 1, BIG, 2 * BIG][rng.below(3) as usize];
            let label = match rng.below(100) {
                0..=34 => {
                    open.retain(|p| p.2 >= now);
                    let expiry = now + DELAY + EXPIRY;
                    let want = if open.len() as u32 >= MAX_OPEN_PROPOSALS {
                        Err(err(VetoWindowError::TooManyOpenProposals))
                    } else if used(&paid, expiry, window) + amount > max {
                        Err(err(VetoWindowError::LimitExceeded))
                    } else {
                        open.push((amount, now + DELAY, expiry));
                        Ok(())
                    };
                    let over = want == Err(err(VetoWindowError::LimitExceeded));
                    assert_eq!(f.try_propose(&f.shop, amount).map(|_| ()), want, "seed {seed}");
                    if over { "proposal over budget" } else { "proposal" }
                }
                35..=74 => {
                    let ready = open.iter().position(|p| p.0 == amount && now >= p.1 && now <= p.2);
                    let fits = used(&paid, now, window) + amount <= max;
                    let got = f.pay_keyless(&f.shop, amount);
                    assert_eq!(got.is_ok(), fits && ready.is_some(), "seed {seed}: {got:?}");
                    if got.is_ok() {
                        open.remove(ready.unwrap());
                        paid.push((now, amount));
                        "paid"
                    } else if !fits {
                        assert_eq!(got, Err(err(VetoWindowError::LimitExceeded)));
                        "payment over budget"
                    } else {
                        "no ready proposal"
                    }
                }
                75..=77 => {
                    max = (1 + rng.below(4) as i128) * BIG;
                    window = WINDOW / 2 * (1 + rng.below(3) as u32);
                    let l = Limits { max_per_window: max, window_ledgers: window, ..f.limits() };
                    f.c.set_limits(&f.account, &RULE_ID, &l);
                    open.clear();
                    "limits changed"
                }
                _ => {
                    f.advance(rng.below(DELAY as u64 * 3) as u32);
                    "wait"
                }
            };
            *seen.entry(label).or_default() += 1;
        }
    }
    std::println!("random keyless outcomes: {seen:?}");
    for label in ["proposal", "proposal over budget", "paid", "payment over budget", "no ready proposal", "limits changed"] {
        assert!(seen.get(label).copied().unwrap_or(0) > 0, "never reached: {label}");
    }
}
