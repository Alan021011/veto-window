#![no_std]
//! # Veto Window policy
//!
//! A policy for OpenZeppelin Stellar smart accounts (`stellar-accounts`).
//! It sits on an agent's context rule, next to OpenZeppelin's
//! `spending_limit` and `recipient_guard`, and adds what they don't have:
//! **large payments wait in public, and a guardian can cancel them.**
//!
//! - `transfer(account, to, amount <= threshold)` passes at once.
//! - A larger transfer needs a proposal: the agent calls [`VetoWindow::propose`],
//!   the payment becomes usable after `delay_ledgers` and lapses
//!   `expiry_ledgers` later. During the wait the guardian may call
//!   [`VetoWindow::cancel`]. The matching transfer consumes the proposal.
//!
//! Larger amounts can wait longer (delay tiers), any one of up to five
//! guardians can veto, and the owner (the account's admin rule) can
//! fast-track a proposal it has checked.
//!
//! **Keyless mode:** on a context rule with no signers, nobody's signature can
//! move money. Every payment must be a matured, unvetoed proposal (small ones
//! too), and anyone may submit it once it has matured. Such a rule must carry
//! its own budget and allowlist ([`VetoWindow::set_limits`]); without them it
//! refuses everything.
//!
//! A guardian can only remove a payment, never add or speed one up. The
//! agent can only propose. Parameters change, and proposals are fast-tracked,
//! only with the smart account's own authorization (its admin rule). See
//! `docs/THREAT_MODEL.md`.

mod storage;

#[cfg(test)]
mod test;

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl, panic_with_error, symbol_short, Address, Env, MuxedAddress, String,
    TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

pub use storage::{Config, DelayTier, Limits, Pending, VetoWindowAccountParams, VetoWindowError};
use storage::*;

#[contract]
pub struct VetoWindow;

#[contractimpl]
impl Policy for VetoWindow {
    type AccountParams = VetoWindowAccountParams;

    /// Called by the smart account for every transfer on the rule's token.
    /// Panics (refusing the payment) unless the call is a plain
    /// `transfer(account, to, amount > 0)` that is either at most the
    /// threshold or matches a matured, unexpired proposal, which it consumes.
    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        // Keyless mode: a rule with no signers at all. Nobody holds a key that
        // can move money on it; only matured, unvetoed proposals can execute,
        // and anyone may submit them (the funds can only go to the proposed
        // recipient, for the proposed amount).
        let keyless = context_rule.signers.is_empty();
        if authenticated_signers.is_empty() && !keyless {
            panic_with_error!(e, VetoWindowError::NotAllowed)
        }
        let config = get_config(e, &smart_account, context_rule.id);
        if is_frozen(e, &smart_account, context_rule.id) {
            panic_with_error!(e, VetoWindowError::Frozen)
        }

        let Context::Contract(ContractContext { contract, fn_name, args }) = &context else {
            panic_with_error!(e, VetoWindowError::NotAllowed)
        };
        if contract != &config.token || fn_name != &symbol_short!("transfer") || args.len() != 3 {
            panic_with_error!(e, VetoWindowError::NotAllowed)
        }
        let from: Address = decode_arg(e, args, 0);
        if from != smart_account {
            panic_with_error!(e, VetoWindowError::NotAllowed)
        }
        let to: MuxedAddress = decode_arg(e, args, 1);
        let amount: i128 = decode_arg(e, args, 2);
        if amount <= 0 {
            panic_with_error!(e, VetoWindowError::InvalidAmount)
        }

        // The rule's own budget and allowlist, when the owner set them. A
        // keyless rule cannot work without them.
        match get_limits(e, &smart_account, context_rule.id) {
            Some(limits) => charge_limits(e, &smart_account, context_rule.id, &limits, &to, amount),
            None if keyless => panic_with_error!(e, VetoWindowError::LimitsRequired),
            None => {}
        }

        if amount <= config.threshold {
            // Without a signer, a small payment would be open to anyone.
            if keyless {
                panic_with_error!(e, VetoWindowError::NotAllowed)
            }
            emit_small_payment(e, &smart_account, context_rule.id, &to, amount);
            return;
        }

        let pending = take_matching(e, &smart_account, context_rule.id, &to, amount);
        emit_executed(e, &smart_account, context_rule.id, &pending);
    }

    /// Installs the policy on a rule scoped to one token contract.
    fn install(
        e: &Env,
        params: Self::AccountParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        let ContextRuleType::CallContract(token) = context_rule.context_type else {
            panic_with_error!(e, VetoWindowError::OnlyCallContractAllowed)
        };
        if has_config(e, &smart_account, context_rule.id) {
            panic_with_error!(e, VetoWindowError::AlreadyInstalled)
        }
        validate_params(e, &params);
        let config = Config::from_params(token, &params);
        set_config(e, &smart_account, context_rule.id, &config);
        emit_installed(e, &smart_account, context_rule.id, &config);
    }

    /// Removes the configuration and every open proposal. The id counter is
    /// kept, so ids are never reused even after a reinstall.
    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if !has_config(e, &smart_account, context_rule.id) {
            panic_with_error!(e, VetoWindowError::NotInstalled)
        }
        remove_all(e, &smart_account, context_rule.id);
        emit_uninstalled(e, &smart_account, context_rule.id);
    }
}

#[contractimpl]
impl VetoWindow {
    /// The agent announces a payment above the threshold, with a short
    /// reason for the guardian (at most 140 bytes). Returns its id.
    /// The payment can be executed from `unlock_ledger` to `expiry_ledger`
    /// (both included), unless the guardian cancels it first.
    pub fn propose(
        e: &Env,
        smart_account: Address,
        context_rule_id: u32,
        to: MuxedAddress,
        amount: i128,
        memo: String,
    ) -> u64 {
        let config = get_config(e, &smart_account, context_rule_id);
        config.agent.require_auth();
        if is_frozen(e, &smart_account, context_rule_id) {
            panic_with_error!(e, VetoWindowError::Frozen)
        }
        if amount <= config.threshold {
            panic_with_error!(e, VetoWindowError::BelowThreshold)
        }
        let pending = add_pending(e, &smart_account, context_rule_id, &config, &to, amount, &memo);
        // Refuse early what could never execute (the panic undoes the write).
        if let Some(limits) = get_limits(e, &smart_account, context_rule_id) {
            check_proposal_limits(e, &smart_account, context_rule_id, &limits, &pending);
        }
        emit_proposed(e, &smart_account, context_rule_id, &pending);
        pending.id
    }

    /// A guardian vetoes an open proposal. It is deleted and can never run.
    pub fn cancel(e: &Env, smart_account: Address, context_rule_id: u32, guardian: Address, id: u64) {
        let config = get_config(e, &smart_account, context_rule_id);
        guardian.require_auth();
        if !config.guardians.contains(&guardian) {
            panic_with_error!(e, VetoWindowError::NotGuardian)
        }
        let pending = remove_pending(e, &smart_account, context_rule_id, id);
        emit_cancelled(e, &smart_account, context_rule_id, &pending, &guardian);
    }

    /// Emergency stop: a guardian deletes every open proposal and freezes
    /// the rule, so even payments under the threshold are refused, until the
    /// account itself calls `unfreeze`. For a leaked agent key. A guardian
    /// can only stop payments this way, never make one.
    pub fn emergency_stop(e: &Env, smart_account: Address, context_rule_id: u32, guardian: Address) -> u32 {
        let config = get_config(e, &smart_account, context_rule_id);
        guardian.require_auth();
        if !config.guardians.contains(&guardian) {
            panic_with_error!(e, VetoWindowError::NotGuardian)
        }
        let cancelled = clear_open(e, &smart_account, context_rule_id);
        set_frozen(e, &smart_account, context_rule_id, true);
        emit_emergency_stop(e, &smart_account, context_rule_id, &guardian, cancelled);
        cancelled
    }

    /// The owner lifts an emergency stop (smart account auth, its admin rule).
    pub fn unfreeze(e: &Env, smart_account: Address, context_rule_id: u32) {
        smart_account.require_auth();
        get_config(e, &smart_account, context_rule_id);
        set_frozen(e, &smart_account, context_rule_id, false);
        emit_unfrozen(e, &smart_account, context_rule_id);
    }

    pub fn is_frozen(e: &Env, smart_account: Address, context_rule_id: u32) -> bool {
        storage::is_frozen(e, &smart_account, context_rule_id)
    }

    /// The owner fast-tracks a proposal it has checked: it can execute now
    /// (still once, with the same recipient and amount, before its expiry).
    /// Needs the smart account's own authorization, i.e. its admin rule; the
    /// agent rule only covers the token contract, so the agent cannot call it.
    pub fn approve(e: &Env, smart_account: Address, context_rule_id: u32, id: u64) {
        smart_account.require_auth();
        get_config(e, &smart_account, context_rule_id);
        let pending = approve_now(e, &smart_account, context_rule_id, id);
        emit_approved_early(e, &smart_account, context_rule_id, &pending);
    }

    /// Changes agent, guardian, threshold, delay or expiry. Only the smart
    /// account itself (through its admin rule) can call this. Open proposals
    /// keep the unlock and expiry ledgers they were created with, unless the
    /// agent changes: then all of them are deleted, so a replaced (perhaps
    /// leaked) key leaves nothing behind that could still be paid.
    pub fn set_params(
        e: &Env,
        smart_account: Address,
        context_rule_id: u32,
        params: VetoWindowAccountParams,
    ) {
        smart_account.require_auth();
        let old = get_config(e, &smart_account, context_rule_id);
        validate_params(e, &params);
        if params.agent != old.agent {
            clear_open(e, &smart_account, context_rule_id);
        }
        let config = Config::from_params(old.token, &params);
        set_config(e, &smart_account, context_rule_id, &config);
        emit_params_updated(e, &smart_account, context_rule_id, &config);
    }

    /// Sets the rule's own budget and allowlist (smart account auth, its
    /// admin rule). Required on a keyless rule, optional on others. They
    /// apply to every payment of the rule, fast-tracked ones included. Open
    /// proposals were made under the old limits, so all of them are deleted;
    /// what was already spent still counts.
    pub fn set_limits(e: &Env, smart_account: Address, context_rule_id: u32, limits: Limits) {
        smart_account.require_auth();
        get_config(e, &smart_account, context_rule_id);
        validate_limits(e, &limits);
        clear_open(e, &smart_account, context_rule_id);
        storage::set_limits(e, &smart_account, context_rule_id, &limits);
        emit_limits_set(e, &smart_account, context_rule_id, &limits);
    }

    pub fn get_limits(e: &Env, smart_account: Address, context_rule_id: u32) -> Option<Limits> {
        storage::get_limits(e, &smart_account, context_rule_id)
    }

    pub fn get_config(e: &Env, smart_account: Address, context_rule_id: u32) -> Config {
        get_config(e, &smart_account, context_rule_id)
    }

    /// All open proposals of a rule, oldest first (expired ones included
    /// until the next `propose` clears them).
    pub fn get_pending(e: &Env, smart_account: Address, context_rule_id: u32) -> Vec<Pending> {
        list_pending(e, &smart_account, context_rule_id)
    }
}

fn decode_arg<T: TryFromVal<Env, Val>>(e: &Env, args: &Vec<Val>, index: u32) -> T {
    args.get(index)
        .and_then(|v| T::try_from_val(e, &v).ok())
        .unwrap_or_else(|| panic_with_error!(e, VetoWindowError::NotAllowed))
}

fn validate_limits(e: &Env, l: &Limits) {
    let mut ok = l.max_per_window > 0
        && l.window_ledgers >= 1
        && l.window_ledgers <= MAX_WINDOW_LEDGERS
        && !l.recipients.is_empty()
        && l.recipients.len() <= MAX_RECIPIENTS;
    for (i, a) in l.recipients.iter().enumerate() {
        if l.recipients.first_index_of(&a) != Some(i as u32) {
            ok = false;
        }
    }
    if !ok {
        panic_with_error!(e, VetoWindowError::InvalidParams)
    }
}

fn validate_params(e: &Env, p: &VetoWindowAccountParams) {
    let mut ok = p.threshold >= 0
        && p.delay_ledgers >= MIN_DELAY_LEDGERS
        && p.delay_ledgers <= MAX_DELAY_LEDGERS
        && p.expiry_ledgers >= 1
        && p.expiry_ledgers <= MAX_EXPIRY_LEDGERS
        && !p.guardians.is_empty()
        && p.guardians.len() <= MAX_GUARDIANS
        && p.tiers.len() <= MAX_TIERS;
    // Guardians: distinct, and never the agent.
    for (i, g) in p.guardians.iter().enumerate() {
        if g == p.agent || p.guardians.first_index_of(&g) != Some(i as u32) {
            ok = false;
        }
    }
    // Tiers: above the threshold, `above` strictly increasing, delays
    // non-decreasing, never shorter than the base delay, within the maximum.
    let mut prev_above = p.threshold;
    let mut prev_delay = p.delay_ledgers;
    for (i, t) in p.tiers.iter().enumerate() {
        let increasing = if i == 0 { t.above >= prev_above } else { t.above > prev_above };
        if !increasing || t.delay_ledgers < prev_delay || t.delay_ledgers > MAX_DELAY_LEDGERS {
            ok = false;
        }
        prev_above = t.above;
        prev_delay = t.delay_ledgers;
    }
    if !ok {
        panic_with_error!(e, VetoWindowError::InvalidParams)
    }
}
