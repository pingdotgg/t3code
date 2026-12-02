//! `conn-server pair`: issues a one-time pairing URL for a running Conn server.

use conn_support::time::iso_from_ms;
use laravel::console::{Console, clap};

use crate::{
    auth::{PAIRING_CODE_TTL_MS, PairingRequest},
    console::{GlobalStateDirArgs, open_auth, parse_scopes_arg, parse_ttl_arg, resolve_scopes},
    home,
};

/// Issue a one-time pairing URL for a running Conn server.
#[derive(Debug, clap::Parser)]
#[command(name = "pair")]
pub struct PairCommand {
    #[command(flatten)]
    pub state: GlobalStateDirArgs,
    /// Space- or comma-separated scope list replacing the default scopes.
    #[arg(
        long = "scopes",
        value_parser = parse_scopes_arg,
        action = clap::ArgAction::Set,
        overrides_with = "scopes"
    )]
    pub scopes: Option<String>,
    /// Pairing credential TTL (e.g. `15m`, `1h`).
    #[arg(long = "ttl", value_parser = parse_ttl_arg)]
    pub ttl: Option<u64>,
    /// Human-readable label for the pairing credential.
    #[arg(long = "label", default_value = "t3 pair")]
    pub label: String,
}

#[laravel::console::command]
impl PairCommand {
    async fn handle(self, console: &mut Console) -> laravel::Result<()> {
        let state_dir = self.state.resolve().map_err(laravel::Error::msg)?;
        let scopes = resolve_scopes(&[], self.scopes.as_deref()).map_err(laravel::Error::msg)?;
        let ttl_ms = self.ttl.unwrap_or(PAIRING_CODE_TTL_MS);
        let label = self.label;

        let (origin, issued) = tokio::task::spawn_blocking(move || {
            let runtime = home::read_runtime_state(&state_dir).ok_or_else(|| {
                format!("No running Conn Server found for {}.", state_dir.display())
            })?;
            let issued = open_auth(&state_dir)?
                .issue_pairing(PairingRequest {
                    scopes,
                    label: Some(label),
                    ttl_ms,
                    session_ttl_ms: None,
                })
                .map_err(|e| e.to_string())?;
            Ok::<_, String>((runtime.origin, issued))
        })
        .await
        .map_err(|e| laravel::Error::msg(e.to_string()))?
        .map_err(laravel::Error::msg)?;

        let label = issued.label.as_deref().unwrap_or("t3 pair");
        let url = format!("{origin}/pair#token={}", issued.code);
        console.line(format!("Pairing with {label} ({origin})."));
        console.line("");
        console.line(format!("Pairing URL: {url}"));
        console.line(format!("Token: {}", issued.code));
        console.line(format!("Expires: {}", iso_from_ms(issued.expires_at_ms)));
        Ok(())
    }
}
