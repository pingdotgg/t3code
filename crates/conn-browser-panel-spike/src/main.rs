#![forbid(unsafe_code)]

use std::io;
use std::process::ExitCode;

fn main() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    match conn_browser_panel_spike::run_stdio(stdin.lock(), stdout.lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            let _ = io::Write::write_fmt(
                &mut io::stderr(),
                format_args!("conn-browser-panel: fatal I/O error: {err}\n"),
            );
            ExitCode::FAILURE
        }
    }
}
