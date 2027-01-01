//! Types, errors, events and storage helpers of the Veto Window policy.
//!
//! Every key includes the smart account address and the context rule id, so
//! accounts (and rules) sharing one policy contract never see each other's
//! data. Everything lives in persistent storage; TTLs are bumped on access.

use soroban_sdk::{
    contracterror, contractevent, contracttype, panic_with_error, Address, Env, MuxedAddress, String, Vec,
};

// ################## CONSTANTS ##################

const DAY_IN_LEDGERS: u32 = 17_280; // ~5 s per ledger
/// Config, the open-proposal index and the frozen flag are kept alive at least
/// as long as the longest possible proposal (max delay + max expiry) plus a
/// margin, so the index can never lapse before a proposal it points to.
pub const CONFIG_EXTEND_AMOUNT: u32 = MAX_DELAY_LEDGERS + MAX_EXPIRY_LEDGERS + 2 * DAY_IN_LEDGERS;
pub const CONFIG_TTL_THRESHOLD: u32 = CONFIG_EXTEND_AMOUNT - DAY_IN_LEDGERS;

/// Shortest allowed wait (~1 minute). Real deployments should use hours.
pub const MIN_DELAY_LEDGERS: u32 = 12;
/// Longest allowed wait (~30 days).
pub const MAX_DELAY_LEDGERS: u32 = 30 * DAY_IN_LEDGERS;
/// Longest time a matured proposal stays usable (~7 days).
pub const MAX_EXPIRY_LEDGERS: u32 = 7 * DAY_IN_LEDGERS;
/// Open proposals allowed per account and rule.
pub const MAX_OPEN_PROPOSALS: u32 = 10;
/// Longest reason the agent may attach to a proposal, in bytes.
pub const MAX_MEMO_LEN: u32 = 140;
/// Guardians per account and rule.
pub const MAX_GUARDIANS: u32 = 5;
/// Extra delay tiers per account and rule.
pub const MAX_TIERS: u32 = 5;
/// Recipients in a rule's own allowlist.
pub const MAX_RECIPIENTS: u32 = 20;
/// Longest rolling window of a rule's own budget (~30 days). Shorter than
/// `CONFIG_EXTEND_AMOUNT`, so the spending history outlives it.
pub const MAX_WINDOW_LEDGERS: u32 = 30 * DAY_IN_LEDGERS;
/// Payments remembered inside one window; further ones are refused.
pub const MAX_SPENDS: u32 = 100;

// ################## TYPES ##################

/// A larger payment waits longer: amounts strictly above `above` wait at
/// least `delay_ledgers`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DelayTier {
    pub above: i128,
    pub delay_ledgers: u32,
}

/// Install parameters (passed as the policy's `install_param`).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VetoWindowAccountParams {
    /// May call `propose`.
    pub agent: Address,
    /// Any one of them may call `cancel`. 1 to 5 distinct addresses, none
    /// equal to `agent`.
    pub guardians: Vec<Address>,
    /// Transfers up to this amount pass without a proposal.
    pub threshold: i128,
    /// Ledgers a proposal above the threshold waits before it can execute.
    pub delay_ledgers: u32,
    /// Optional longer waits for larger amounts (up to 5, `above` strictly
    /// increasing, delays non-decreasing and at least `delay_ledgers`).
    pub tiers: Vec<DelayTier>,
    /// Ledgers a matured proposal stays usable.
    pub expiry_ledgers: u32,
}

/// Stored configuration of one (account, rule).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// The token contract the rule is scoped to.
    pub token: Address,
    pub agent: Address,
    pub guardians: Vec<Address>,
    pub threshold: i128,
    pub delay_ledgers: u32,
    pub tiers: Vec<DelayTier>,
    pub expiry_ledgers: u32,
}

impl Config {
    pub fn from_params(token: Address, p: &VetoWindowAccountParams) -> Self {
        Config {
            token,
            agent: p.agent.clone(),
            guardians: p.guardians.clone(),
            threshold: p.threshold,
            delay_ledgers: p.delay_ledgers,
            tiers: p.tiers.clone(),
            expiry_ledgers: p.expiry_ledgers,
        }
    }

    /// The wait for a proposal of `amount`: the longest tier it exceeds.
    pub fn delay_for(&self, amount: i128) -> u32 {
        let mut delay = self.delay_ledgers;
        for tier in self.tiers.iter() {
            if amount > tier.above && tier.delay_ledgers > delay {
                delay = tier.delay_ledgers;
            }
        }
        delay
    }
}

/// The rule's own budget and allowlist, set by the owner. OpenZeppelin's
/// `spending_limit` and `recipient_guard` need an authenticated signer, so a
/// keyless rule cannot carry them; it must have these instead.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Limits {
    /// Most that can leave within any `window_ledgers` ledgers.
    pub max_per_window: i128,
    pub window_ledgers: u32,
    /// The only addresses that can be paid. 1 to 20, distinct.
    pub recipients: Vec<Address>,
}

/// One executed payment, remembered while it is inside the window.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Spend {
    pub ledger: u32,
    pub amount: i128,
}

/// A proposed large payment.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pending {
    pub id: u64,
    pub to: MuxedAddress,
    pub amount: i128,
    /// Why the agent wants to pay (for the guardian; not checked on chain).
    pub memo: String,
    /// First ledger at which it may execute.
    pub unlock_ledger: u32,
    /// Last ledger at which it may execute.
    pub expiry_ledger: u32,
}

#[contracttype]
pub enum VetoWindowStorageKey {
    Config(Address, u32),
    NextId(Address, u32),
    Open(Address, u32),
    Pending(Address, u32, u64),
    /// Set by a guardian's emergency stop; cleared only by the account.
    Frozen(Address, u32),
    Limits(Address, u32),
    Spends(Address, u32),
}

// ################## ERRORS ##################

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VetoWindowError {
    NotInstalled = 4100,
    AlreadyInstalled = 4101,
    OnlyCallContractAllowed = 4102,
    InvalidParams = 4103,
    /// Not a plain `transfer(account, to, amount)` on the rule's token.
    NotAllowed = 4104,
    InvalidAmount = 4105,
    /// Above the threshold and no proposal with this exact `to` and `amount`.
    NoMatchingProposal = 4106,
    /// A matching proposal exists but its wait is not over.
    ProposalNotMatured = 4107,
    /// A matching proposal exists but it lapsed.
    ProposalExpired = 4108,
    TooManyOpenProposals = 4109,
    ProposalNotFound = 4110,
    /// `propose` for an amount that needs no proposal.
    BelowThreshold = 4111,
    /// `cancel` by an address that is not one of the guardians.
    NotGuardian = 4112,
    /// The rule is frozen by a guardian's emergency stop.
    Frozen = 4113,
    /// The proposal's reason is longer than `MAX_MEMO_LEN` bytes.
    MemoTooLong = 4114,
    /// A keyless rule (no signers) without its own `Limits`.
    LimitsRequired = 4115,
    /// The recipient is not in the rule's own allowlist.
    RecipientNotAllowed = 4116,
    /// The payment would exceed the rule's own budget for the window.
    LimitExceeded = 4117,
}

// ################## EVENTS ##################

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proposed {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub id: u64,
    pub to: MuxedAddress,
    pub amount: i128,
    pub memo: String,
    pub unlock_ledger: u32,
    pub expiry_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Cancelled {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub id: u64,
    pub guardian: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EmergencyStop {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub guardian: Address,
    pub cancelled: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Unfrozen {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApprovedEarly {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub id: u64,
    pub unlock_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Executed {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub id: u64,
    pub to: MuxedAddress,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SmallPaymentAllowed {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub to: MuxedAddress,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VetoWindowInstalled {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub config: Config,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VetoWindowParamsUpdated {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub config: Config,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LimitsSet {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
    pub limits: Limits,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VetoWindowUninstalled {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
}

pub fn emit_proposed(e: &Env, a: &Address, rule: u32, p: &Pending) {
    Proposed {
        smart_account: a.clone(),
        context_rule_id: rule,
        id: p.id,
        to: p.to.clone(),
        amount: p.amount,
        memo: p.memo.clone(),
        unlock_ledger: p.unlock_ledger,
        expiry_ledger: p.expiry_ledger,
    }
    .publish(e);
}

pub fn emit_cancelled(e: &Env, a: &Address, rule: u32, p: &Pending, guardian: &Address) {
    Cancelled { smart_account: a.clone(), context_rule_id: rule, id: p.id, guardian: guardian.clone() }
        .publish(e);
}

pub fn emit_emergency_stop(e: &Env, a: &Address, rule: u32, guardian: &Address, cancelled: u32) {
    EmergencyStop { smart_account: a.clone(), context_rule_id: rule, guardian: guardian.clone(), cancelled }
        .publish(e);
}

pub fn emit_unfrozen(e: &Env, a: &Address, rule: u32) {
    Unfrozen { smart_account: a.clone(), context_rule_id: rule }.publish(e);
}

pub fn emit_approved_early(e: &Env, a: &Address, rule: u32, p: &Pending) {
    ApprovedEarly { smart_account: a.clone(), context_rule_id: rule, id: p.id, unlock_ledger: p.unlock_ledger }
        .publish(e);
}

pub fn emit_executed(e: &Env, a: &Address, rule: u32, p: &Pending) {
    Executed {
        smart_account: a.clone(),
        context_rule_id: rule,
        id: p.id,
        to: p.to.clone(),
        amount: p.amount,
    }
    .publish(e);
}

pub fn emit_small_payment(e: &Env, a: &Address, rule: u32, to: &MuxedAddress, amount: i128) {
    SmallPaymentAllowed { smart_account: a.clone(), context_rule_id: rule, to: to.clone(), amount }
        .publish(e);
}

pub fn emit_installed(e: &Env, a: &Address, rule: u32, c: &Config) {
    VetoWindowInstalled { smart_account: a.clone(), context_rule_id: rule, config: c.clone() }
        .publish(e);
}

pub fn emit_params_updated(e: &Env, a: &Address, rule: u32, c: &Config) {
    VetoWindowParamsUpdated { smart_account: a.clone(), context_rule_id: rule, config: c.clone() }
        .publish(e);
}

pub fn emit_limits_set(e: &Env, a: &Address, rule: u32, l: &Limits) {
    LimitsSet { smart_account: a.clone(), context_rule_id: rule, limits: l.clone() }.publish(e);
}

pub fn emit_uninstalled(e: &Env, a: &Address, rule: u32) {
    VetoWindowUninstalled { smart_account: a.clone(), context_rule_id: rule }.publish(e);
}

// ################## STORAGE ##################

fn bump(e: &Env, key: &VetoWindowStorageKey) {
    e.storage().persistent().extend_ttl(key, CONFIG_TTL_THRESHOLD, CONFIG_EXTEND_AMOUNT);
}

pub fn has_config(e: &Env, a: &Address, rule: u32) -> bool {
    e.storage().persistent().has(&VetoWindowStorageKey::Config(a.clone(), rule))
}

pub fn get_config(e: &Env, a: &Address, rule: u32) -> Config {
    let key = VetoWindowStorageKey::Config(a.clone(), rule);
    let config: Config = e
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| panic_with_error!(e, VetoWindowError::NotInstalled));
    bump(e, &key);
    config
}

pub fn set_config(e: &Env, a: &Address, rule: u32, c: &Config) {
    let key = VetoWindowStorageKey::Config(a.clone(), rule);
    e.storage().persistent().set(&key, c);
    bump(e, &key);
}

fn get_open(e: &Env, a: &Address, rule: u32) -> Vec<u64> {
    let key = VetoWindowStorageKey::Open(a.clone(), rule);
    e.storage().persistent().get(&key).unwrap_or_else(|| Vec::new(e))
}

fn set_open(e: &Env, a: &Address, rule: u32, open: &Vec<u64>) {
    let key = VetoWindowStorageKey::Open(a.clone(), rule);
    if open.is_empty() {
        e.storage().persistent().remove(&key);
    } else {
        e.storage().persistent().set(&key, open);
        bump(e, &key);
    }
}

fn pending_key(a: &Address, rule: u32, id: u64) -> VetoWindowStorageKey {
    VetoWindowStorageKey::Pending(a.clone(), rule, id)
}

fn get_pending_entry(e: &Env, a: &Address, rule: u32, id: u64) -> Option<Pending> {
    e.storage().persistent().get(&pending_key(a, rule, id))
}

pub fn list_pending(e: &Env, a: &Address, rule: u32) -> Vec<Pending> {
    let mut out = Vec::new(e);
    for id in get_open(e, a, rule).iter() {
        if let Some(p) = get_pending_entry(e, a, rule, id) {
            out.push_back(p);
        }
    }
    out
}

/// Stores a new proposal after dropping lapsed ones.
pub fn add_pending(
    e: &Env,
    a: &Address,
    rule: u32,
    config: &Config,
    to: &MuxedAddress,
    amount: i128,
    memo: &String,
) -> Pending {
    if memo.len() > MAX_MEMO_LEN {
        panic_with_error!(e, VetoWindowError::MemoTooLong)
    }
    let now = e.ledger().sequence();

    // Drop lapsed proposals so they don't hold a slot forever.
    let mut open = Vec::new(e);
    for id in get_open(e, a, rule).iter() {
        match get_pending_entry(e, a, rule, id) {
            Some(p) if p.expiry_ledger >= now => open.push_back(id),
            _ => e.storage().persistent().remove(&pending_key(a, rule, id)),
        }
    }
    if open.len() >= MAX_OPEN_PROPOSALS {
        panic_with_error!(e, VetoWindowError::TooManyOpenProposals)
    }

    // Monotonic id, never reset (not even by uninstall).
    let id_key = VetoWindowStorageKey::NextId(a.clone(), rule);
    let id: u64 = e.storage().persistent().get(&id_key).unwrap_or(0);
    e.storage().persistent().set(&id_key, &(id + 1));
    bump(e, &id_key);

    let unlock_ledger = now + config.delay_for(amount);
    let pending = Pending {
        id,
        to: to.clone(),
        amount,
        memo: memo.clone(),
        unlock_ledger,
        expiry_ledger: unlock_ledger + config.expiry_ledgers,
    };
    let key = pending_key(a, rule, id);
    e.storage().persistent().set(&key, &pending);
    // Keep the entry alive at least one day past its expiry.
    let live_for = (pending.expiry_ledger - now + DAY_IN_LEDGERS).min(e.storage().max_ttl());
    e.storage().persistent().extend_ttl(&key, live_for, live_for);

    open.push_back(id);
    set_open(e, a, rule, &open);
    pending
}

/// Owner fast-track: an open proposal becomes executable now. Its expiry
/// ledger does not move.
pub fn approve_now(e: &Env, a: &Address, rule: u32, id: u64) -> Pending {
    if !get_open(e, a, rule).contains(id) {
        panic_with_error!(e, VetoWindowError::ProposalNotFound)
    }
    let key = pending_key(a, rule, id);
    let mut pending: Pending = e
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| panic_with_error!(e, VetoWindowError::ProposalNotFound));
    let now = e.ledger().sequence();
    if now > pending.expiry_ledger {
        panic_with_error!(e, VetoWindowError::ProposalExpired)
    }
    if pending.unlock_ledger > now {
        pending.unlock_ledger = now;
        e.storage().persistent().set(&key, &pending);
    }
    pending
}

/// Removes an open proposal (guardian veto).
pub fn remove_pending(e: &Env, a: &Address, rule: u32, id: u64) -> Pending {
    let open = get_open(e, a, rule);
    let Some(index) = open.first_index_of(id) else {
        panic_with_error!(e, VetoWindowError::ProposalNotFound)
    };
    let pending = get_pending_entry(e, a, rule, id)
        .unwrap_or_else(|| panic_with_error!(e, VetoWindowError::ProposalNotFound));
    let mut open = open;
    open.remove(index);
    set_open(e, a, rule, &open);
    e.storage().persistent().remove(&pending_key(a, rule, id));
    pending
}

/// Finds and consumes the oldest matured, unexpired proposal with exactly
/// this `to` and `amount`. Panics with the most useful reason otherwise.
pub fn take_matching(e: &Env, a: &Address, rule: u32, to: &MuxedAddress, amount: i128) -> Pending {
    let now = e.ledger().sequence();
    let mut too_early = false;
    let mut expired = false;
    for id in get_open(e, a, rule).iter() {
        let Some(p) = get_pending_entry(e, a, rule, id) else { continue };
        if &p.to != to || p.amount != amount {
            continue;
        }
        if now < p.unlock_ledger {
            too_early = true;
        } else if now > p.expiry_ledger {
            expired = true;
        } else {
            return remove_pending(e, a, rule, id);
        }
    }
    if too_early {
        panic_with_error!(e, VetoWindowError::ProposalNotMatured)
    }
    if expired {
        panic_with_error!(e, VetoWindowError::ProposalExpired)
    }
    panic_with_error!(e, VetoWindowError::NoMatchingProposal)
}

/// Deletes every open proposal; returns how many there were.
pub fn clear_open(e: &Env, a: &Address, rule: u32) -> u32 {
    let open = get_open(e, a, rule);
    for id in open.iter() {
        e.storage().persistent().remove(&pending_key(a, rule, id));
    }
    e.storage().persistent().remove(&VetoWindowStorageKey::Open(a.clone(), rule));
    open.len()
}

/// Deletes config, limits, open proposals and the frozen flag; keeps the id
/// counter.
pub fn remove_all(e: &Env, a: &Address, rule: u32) {
    clear_open(e, a, rule);
    set_frozen(e, a, rule, false);
    e.storage().persistent().remove(&VetoWindowStorageKey::Limits(a.clone(), rule));
    e.storage().persistent().remove(&VetoWindowStorageKey::Spends(a.clone(), rule));
    e.storage().persistent().remove(&VetoWindowStorageKey::Config(a.clone(), rule));
}

pub fn is_frozen(e: &Env, a: &Address, rule: u32) -> bool {
    let key = VetoWindowStorageKey::Frozen(a.clone(), rule);
    let frozen = e.storage().persistent().has(&key);
    if frozen {
        e.storage().persistent().extend_ttl(&key, CONFIG_TTL_THRESHOLD, CONFIG_EXTEND_AMOUNT);
    }
    frozen
}

pub fn set_frozen(e: &Env, a: &Address, rule: u32, frozen: bool) {
    let key = VetoWindowStorageKey::Frozen(a.clone(), rule);
    if frozen {
        e.storage().persistent().set(&key, &true);
        e.storage().persistent().extend_ttl(&key, CONFIG_TTL_THRESHOLD, CONFIG_EXTEND_AMOUNT);
    } else {
        e.storage().persistent().remove(&key);
    }
}

pub fn get_limits(e: &Env, a: &Address, rule: u32) -> Option<Limits> {
    let key = VetoWindowStorageKey::Limits(a.clone(), rule);
    let limits = e.storage().persistent().get(&key);
    if limits.is_some() {
        bump(e, &key);
    }
    limits
}

/// Replaces the limits. What was already spent still counts.
pub fn set_limits(e: &Env, a: &Address, rule: u32, limits: &Limits) {
    let key = VetoWindowStorageKey::Limits(a.clone(), rule);
    e.storage().persistent().set(&key, limits);
    bump(e, &key);
}

fn get_spends(e: &Env, a: &Address, rule: u32) -> Vec<Spend> {
    e.storage().persistent().get(&VetoWindowStorageKey::Spends(a.clone(), rule)).unwrap_or_else(|| Vec::new(e))
}

/// Refuses a payment of `amount` to `to` that would not fit the limits at
/// ledger `at`, given what was already `spent`.
fn check_limits(e: &Env, limits: &Limits, spent: &Vec<Spend>, to: &MuxedAddress, amount: i128, at: u32) {
    if !limits.recipients.contains(to.address()) {
        panic_with_error!(e, VetoWindowError::RecipientNotAllowed)
    }
    let mut left = limits.max_per_window.saturating_sub(amount);
    let mut in_window = 0;
    for s in spent.iter() {
        if at - s.ledger < limits.window_ledgers {
            in_window += 1;
            left = left.saturating_sub(s.amount);
        }
    }
    if left < 0 || in_window >= MAX_SPENDS {
        panic_with_error!(e, VetoWindowError::LimitExceeded)
    }
}

/// Refuses a proposal that could not be paid even on its last usable ledger:
/// the budget already spent by then is counted. Other open proposals are not
/// (they reserve nothing), so a proposal let in here can still be refused
/// when it is paid.
pub fn check_proposal_limits(e: &Env, a: &Address, rule: u32, limits: &Limits, p: &Pending) {
    check_limits(e, limits, &get_spends(e, a, rule), &p.to, p.amount, p.expiry_ledger);
}

/// Checks a payment against the limits and adds it to the rolling window.
pub fn charge_limits(e: &Env, a: &Address, rule: u32, limits: &Limits, to: &MuxedAddress, amount: i128) {
    let now = e.ledger().sequence();
    let old = get_spends(e, a, rule);
    check_limits(e, limits, &old, to, amount, now);
    // Kept for the longest window, so widening the window later still counts
    // what was spent before.
    let mut kept: Vec<Spend> = Vec::new(e);
    for s in old.iter() {
        if now - s.ledger < MAX_WINDOW_LEDGERS {
            kept.push_back(s);
        }
    }
    // Older payments outside the current window make room first.
    while kept.len() >= MAX_SPENDS {
        kept.pop_front();
    }
    kept.push_back(Spend { ledger: now, amount });
    let key = VetoWindowStorageKey::Spends(a.clone(), rule);
    e.storage().persistent().set(&key, &kept);
    bump(e, &key);
}
