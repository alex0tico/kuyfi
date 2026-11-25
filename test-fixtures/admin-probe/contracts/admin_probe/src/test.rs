#![cfg(test)]
extern crate std;

use super::{AdminProbe, AdminProbeClient, DataKey, Error, FeeWithdrawn, INITIAL_FEES};
use soroban_sdk::testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _};
use soroban_sdk::xdr::{ScErrorCode, ScErrorType};
use soroban_sdk::{symbol_short, Address, Env, Event, IntoVal};

fn setup() -> (Env, Address, AdminProbeClient<'static>) {
    let env = Env::default();
    let id = env.register(AdminProbe, ());
    let client = AdminProbeClient::new(&env, &id);
    (env, id, client)
}

fn fees(env: &Env, id: &Address) -> i128 {
    env.as_contract(id, || env.storage().instance().get(&DataKey::Fees).unwrap())
}

// ---- initialize ----

#[test]
fn initialize_stores_admin_and_seeds_fees_once() {
    let (env, id, client) = setup();
    let admin = Address::generate(&env);
    client.initialize(&admin);
    assert_eq!(client.get_value(), 0);
    assert_eq!(fees(&env, &id), INITIAL_FEES);

    // A second initialize cannot replace the admin.
    let intruder = Address::generate(&env);
    assert_eq!(client.try_initialize(&intruder), Err(Ok(Error::AlreadyInitialized)));
    env.mock_all_auths();
    client.set_value(&admin, &7);
    assert_eq!(client.get_value(), 7);
}

// ---- set_value (the correctly guarded control) ----

#[test]
fn set_value_by_admin_requires_and_records_the_admin_auth() {
    let (env, id, client) = setup();
    let admin = Address::generate(&env);
    client.initialize(&admin);
    env.mock_all_auths();
    client.set_value(&admin, &42);
    // env.auths() describes the LAST invocation: check it before any other call.
    assert_eq!(
        env.auths(),
        std::vec![(
            admin.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((id.clone(), symbol_short!("set_value"), (admin.clone(), 42u32).into_val(&env))),
                sub_invocations: std::vec![],
            }
        )]
    );
    assert_eq!(client.get_value(), 42);
}

#[test]
fn set_value_by_a_non_admin_is_refused_even_with_its_own_auth() {
    let (env, _id, client) = setup();
    let admin = Address::generate(&env);
    client.initialize(&admin);
    env.mock_all_auths();
    let other = Address::generate(&env);
    assert_eq!(client.try_set_value(&other, &1), Err(Ok(Error::NotAdmin)));
    assert_eq!(client.get_value(), 0);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn set_value_without_any_auth_fails() {
    let (env, _id, client) = setup();
    let admin = Address::generate(&env);
    client.initialize(&admin);
    // No mock_all_auths: the admin did not sign.
    client.set_value(&admin, &1);
}

#[test]
fn set_value_before_initialize_is_not_initialized() {
    let (env, _id, client) = setup();
    env.mock_all_auths();
    let someone = Address::generate(&env);
    assert_eq!(client.try_set_value(&someone, &1), Err(Ok(Error::NotInitialized)));
}

// ---- get_value (public) ----

#[test]
fn get_value_is_public_and_needs_no_auth() {
    let (env, _id, client) = setup();
    assert_eq!(client.get_value(), 0); // before initialize
    let admin = Address::generate(&env);
    client.initialize(&admin);
    assert_eq!(client.get_value(), 0);
    assert!(env.auths().is_empty());
}

// ---- withdraw_fee (the INTENTIONAL bug) ----

#[test]
fn bug_withdraw_fee_lets_any_account_drain_fees_without_any_auth() {
    let (env, id, client) = setup();
    let admin = Address::generate(&env);
    client.initialize(&admin);
    let attacker = Address::generate(&env);

    // No mock_all_auths, not the admin: it still succeeds. This is the bug.
    client.withdraw_fee(&attacker, &400_000);
    // auths() and events() describe the LAST invocation: check them first.
    assert!(env.auths().is_empty(), "nobody had to authorize the withdrawal");
    assert_eq!(
        env.events().all(),
        std::vec![FeeWithdrawn { to: attacker.clone(), amount: 400_000 }.to_xdr(&env, &id)]
    );
    assert_eq!(fees(&env, &id), INITIAL_FEES - 400_000);

    // And it can take the rest.
    client.withdraw_fee(&attacker, &600_000);
    assert_eq!(fees(&env, &id), 0);
}

#[test]
fn withdraw_fee_still_validates_the_amount() {
    let (env, id, client) = setup();
    let admin = Address::generate(&env);
    client.initialize(&admin);
    let to = Address::generate(&env);
    assert_eq!(client.try_withdraw_fee(&to, &0), Err(Ok(Error::InvalidAmount)));
    assert_eq!(client.try_withdraw_fee(&to, &-5), Err(Ok(Error::InvalidAmount)));
    assert_eq!(client.try_withdraw_fee(&to, &(INITIAL_FEES + 1)), Err(Ok(Error::InsufficientFees)));
    assert_eq!(fees(&env, &id), INITIAL_FEES);
}

#[test]
fn withdraw_fee_before_initialize_is_not_initialized() {
    let (env, _id, client) = setup();
    let to = Address::generate(&env);
    assert_eq!(client.try_withdraw_fee(&to, &1), Err(Ok(Error::NotInitialized)));
}

// ---- compute (INTENTIONAL unchecked-arithmetic bugs) ----

/// How a contract PANIC surfaces in native tests: a host error, not a typed
/// contract error (those are Error(Contract, #n)). On-chain the same trap is
/// Error(WasmVm, InvalidAction).
fn panic_error() -> soroban_sdk::Error {
    soroban_sdk::Error::from_type_and_code(ScErrorType::Context, ScErrorCode::InvalidAction)
}

#[test]
fn compute_returns_x_for_small_nonzero_inputs_and_needs_no_auth() {
    let (env, _id, client) = setup();
    assert_eq!(client.compute(&6, &7), 6);
    assert_eq!(client.compute(&0, &5), 0);
    assert!(env.auths().is_empty());
}

#[test]
fn bug_compute_traps_on_multiplication_overflow() {
    let (_env, _id, client) = setup();
    // u32::MAX * 2 overflows: the contract panics instead of returning an error.
    assert_eq!(client.try_compute(&u32::MAX, &2), Err(Ok(panic_error())));
    // Just below the limit still works: 65_535 * 65_537 = u32::MAX.
    assert_eq!(client.compute(&65_535, &65_537), 65_535);
}

#[test]
fn bug_compute_traps_on_division_by_zero() {
    let (_env, _id, client) = setup();
    // y = 0 is not validated: x * 0 = 0, then 0 / 0 panics.
    assert_eq!(client.try_compute(&5, &0), Err(Ok(panic_error())));
}
