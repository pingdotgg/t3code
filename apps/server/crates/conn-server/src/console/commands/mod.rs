//! Conn CLI command implementations registered with `laravel-rust`.

use laravel::console::Commands;

pub mod auth;
pub mod environment;
pub mod pair;
pub mod project;
pub mod thread;

pub fn register(commands: &mut Commands) {
    commands.add::<pair::PairCommand>();
    commands.add::<auth::AuthCommand>();
    commands.add::<project::ProjectCommand>();
    commands.add::<thread::ThreadCommand>();
    commands.add::<environment::EnvironmentCommand>();
}
