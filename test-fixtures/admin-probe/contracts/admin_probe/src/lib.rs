#![no_std]

//! admin-probe: a minimal Soroban contract owned by Kuyfi, deployed on
//! Stellar TESTNET ONLY, so Kuyfi's CLI and MCP can be run against a real,
//! known contract and their results compared ("parity runs").
//!
//! It has one correctly guarded admin function (`set_value`) and ONE
//! INTENTIONAL, DOCUMENTED BUG (`withdraw_fee`, see below) so that Kuyfi has
//! something real to find. Never deploy this to Mainnet or reuse it as a
//! template: the bug is on purpose.
//!
//! No real assets move. "Fees" are an internal counter that `initialize`
//! seeds with `INITIAL_FEES`; `withdraw_fee` only decrements it and emits an
//! event, which is enough to show on the ledger that anyone could withdraw.

use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, Address, Env};

/// Simulated fee balance the contract starts with (not a real asset).
pub const INITIAL_FEES: i128 = 1_000_000;

// Instance storage lives as long as the contract instance; every write
// extends it so the Testnet deployment does not get archived between runs.
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Value,
    Fees,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    /// `caller` authorized the call but is not the admin.
    NotAdmin = 3,
    /// `amount` must be greater than zero.
    InvalidAmount = 4,
    /// `amount` is larger than the remaining simulated fees.
    InsufficientFees = 5,
}

/// Emitted by `withdraw_fee`: who received how much of the simulated fees.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeWithdrawn {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

#[contract]
pub struct AdminProbe;

fn extend_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn admin(env: &Env) -> Result<Address, Error> {
    env.storage().instance().get(&DataKey::Admin).ok_or(Error::NotInitialized)
}

#[contractimpl]
impl AdminProbe {
    /// One-time setup: stores the admin and seeds the simulated fees.
    /// Refuses a second call so the admin cannot be replaced.
    pub fn initialize(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Value, &0u32);
        env.storage().instance().set(&DataKey::Fees, &INITIAL_FEES);
        extend_instance(&env);
        Ok(())
    }

    /// Admin only, correctly guarded (the control case): `caller` must
    /// authorize the call AND be the stored admin.
    pub fn set_value(env: Env, caller: Address, value: u32) -> Result<(), Error> {
        caller.require_auth();
        if caller != admin(&env)? {
            return Err(Error::NotAdmin);
        }

        env.storage().instance().set(&DataKey::Value, &value);
        extend_instance(&env);
        Ok(())
    }

    /// Public read: the last value set by the admin (0 before any set).
    pub fn get_value(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Value).unwrap_or(0)
    }

    /// Withdraws `amount` of the simulated fees to `to`.
    ///
    /// ┌──────────────────────────────────────────────────────────────────┐
    /// │ INTENTIONAL BUG (broken access control), kept on purpose for    │
    /// │ Kuyfi to find: this is an admin operation but it checks NEITHER  │
    /// │ `require_auth` NOR that the caller is the admin. Any account can │
    /// │ call it and drain the fees to any address.                       │
    /// │ The fix would be, before touching storage:                       │
    /// │     let admin = admin(&env)?;                                    │
    /// │     admin.require_auth();                                        │
    /// └──────────────────────────────────────────────────────────────────┘
    ///
    /// It does validate the amount (positive, not above the balance), so a
    /// rejected withdrawal is a business rule, not the access control.
    pub fn withdraw_fee(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        // INTENTIONALLY MISSING: admin(&env)?.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }

        let fees: i128 = env.storage().instance().get(&DataKey::Fees).ok_or(Error::NotInitialized)?;
        if amount > fees {
            return Err(Error::InsufficientFees);
        }

        env.storage().instance().set(&DataKey::Fees, &(fees - amount));
        extend_instance(&env);
        FeeWithdrawn { to, amount }.publish(&env);
        Ok(())
    }

    /// Public arithmetic helper: returns `(x * y) / y`.
    ///
    /// ┌──────────────────────────────────────────────────────────────────┐
    /// │ INTENTIONAL BUGS (unchecked arithmetic), detectable by a plain   │
    /// │ simulation, kept on purpose for Kuyfi to find:                   │
    /// │  1. `x * y` uses no `checked_mul`: with large inputs (e.g.       │
    /// │     x = u32::MAX, y = 2) it overflows. The release profile has   │
    /// │     `overflow-checks = true`, so the contract traps (panics)     │
    /// │     instead of returning a typed error.                          │
    /// │  2. It divides by `y` without validating `y != 0`: y = 0 traps   │
    /// │     with a division by zero.                                     │
    /// │ The fix would be to return a contract error instead of trapping: │
    /// │     let product = x.checked_mul(y).ok_or(Error::Overflow)?;      │
    /// │     product.checked_div(y).ok_or(Error::DivisionByZero)          │
    /// └──────────────────────────────────────────────────────────────────┘
    pub fn compute(_env: Env, x: u32, y: u32) -> u32 {
        // INTENTIONALLY UNCHECKED: no checked_mul, no y == 0 guard.
        let product = x * y;
        product / y
    }
}

#[cfg(test)]
mod test;
