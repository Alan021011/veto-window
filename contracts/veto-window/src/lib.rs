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
//! The guardian can only remove a payment, never add or speed one up. The
//! agent can only propose. Parameters change only with the smart account's
//! own authorization (its admin rule). See `docs/THREAT_MODEL.md`.

mod storage;

#[cfg(test)]
mod test;

use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl, panic_with_error, symbol_short, Address, Env, MuxedAddress,
    TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

pub use storage::{Config, Pending, VetoWindowAccountParams, VetoWindowError};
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
        if authenticated_signers.is_empty() {
            panic_with_error!(e, VetoWindowError::NotAllowed)
        }
        let config = get_config(e, &smart_account, context_rule.id);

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

        if amount <= config.threshold {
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
    /// The agent announces a payment above the threshold. Returns its id.
    /// The payment can be executed from `unlock_ledger` to `expiry_ledger`
    /// (both included), unless the guardian cancels it first.
    pub fn propose(
        e: &Env,
        smart_account: Address,
        context_rule_id: u32,
        to: MuxedAddress,
        amount: i128,
    ) -> u64 {
        let config = get_config(e, &smart_account, context_rule_id);
        config.agent.require_auth();
        if amount <= config.threshold {
            panic_with_error!(e, VetoWindowError::BelowThreshold)
        }
        let pending = add_pending(e, &smart_account, context_rule_id, &config, &to, amount);
        emit_proposed(e, &smart_account, context_rule_id, &pending);
        pending.id
    }

    /// The guardian vetoes an open proposal. It is deleted and can never run.
    pub fn cancel(e: &Env, smart_account: Address, context_rule_id: u32, id: u64) {
        let config = get_config(e, &smart_account, context_rule_id);
        config.guardian.require_auth();
        let pending = remove_pending(e, &smart_account, context_rule_id, id);
        emit_cancelled(e, &smart_account, context_rule_id, &pending);
    }

    /// Changes agent, guardian, threshold, delay or expiry. Only the smart
    /// account itself (through its admin rule) can call this. Open proposals
    /// keep the unlock and expiry ledgers they were created with.
    pub fn set_params(
        e: &Env,
        smart_account: Address,
        context_rule_id: u32,
        params: VetoWindowAccountParams,
    ) {
        smart_account.require_auth();
        let old = get_config(e, &smart_account, context_rule_id);
        validate_params(e, &params);
        let config = Config::from_params(old.token, &params);
        set_config(e, &smart_account, context_rule_id, &config);
        emit_params_updated(e, &smart_account, context_rule_id, &config);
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

fn validate_params(e: &Env, p: &VetoWindowAccountParams) {
    let ok = p.agent != p.guardian
        && p.threshold >= 0
        && p.delay_ledgers >= MIN_DELAY_LEDGERS
        && p.delay_ledgers <= MAX_DELAY_LEDGERS
        && p.expiry_ledgers >= 1
        && p.expiry_ledgers <= MAX_EXPIRY_LEDGERS;
    if !ok {
        panic_with_error!(e, VetoWindowError::InvalidParams)
    }
}
