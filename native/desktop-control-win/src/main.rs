// Tandem's desktop helper for Windows: the same line protocol as native/desktop-control (Swift).
// The contract is in docs/internals/19_desktop-control.md#helper-contract.
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod capture;
#[cfg(windows)]
mod gesture;
#[cfg(windows)]
mod helper;
#[cfg(windows)]
mod hooks;
#[cfg(windows)]
mod input;
#[cfg(windows)]
mod state;

#[cfg(windows)]
fn main() {
    helper::run();
}

#[cfg(not(windows))]
fn main() {
    eprintln!("t3-desktop-control (native/desktop-control-win) runs only on Windows.");
    std::process::exit(1);
}
