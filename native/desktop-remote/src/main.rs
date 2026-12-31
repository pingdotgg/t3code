//! Streams this host's desktop to the T3 Code server that started it and applies the viewer's
//! input. It takes no arguments, opens no socket and runs nothing: commands arrive on stdin
//! (`protocol.rs`), JPEG frames leave on stdout (`frame.rs`), and it ends when stdin does.

use std::process::ExitCode;
use std::sync::atomic::AtomicBool;

mod frame;
mod input;
mod keys;
mod protocol;
mod session;

// One adapter per host, each with `pub fn open() -> Result<impl session::Desktop, Failure>`.
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;
#[cfg(target_os = "linux")]
mod x11;

#[cfg(target_os = "macos")]
use macos as host;
#[cfg(windows)]
use windows as host;
#[cfg(target_os = "linux")]
use x11 as host;

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
compile_error!("t3-desktop-remote streams Linux (X11), macOS and Windows hosts only");

static TERMINATED: AtomicBool = AtomicBool::new(false);

/// A termination signal ends the session the way stdin ending does, so held keys are released.
#[cfg(unix)]
fn watch_termination() {
    extern "C" fn terminate(_signal: libc::c_int) {
        TERMINATED.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        // SAFETY: the handler only stores to an atomic, which is async-signal-safe.
        unsafe {
            libc::signal(
                signal,
                terminate as extern "C" fn(libc::c_int) as libc::sighandler_t,
            );
        }
    }
}

#[cfg(not(unix))]
fn watch_termination() {}

fn main() -> ExitCode {
    watch_termination();
    match host::open().and_then(|desktop| session::run(desktop, &TERMINATED)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(failure) => {
            eprintln!("t3-desktop-remote: {}", failure.message());
            ExitCode::from(failure.exit_code())
        }
    }
}
