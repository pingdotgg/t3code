//! `conn-server auth pairing|session ...`: manage pairing credentials and bearer sessions.

use conn_support::time::iso_from_ms;
use laravel::console::{Console, clap};
use serde_json::{Value, json};

use crate::{
    auth::{PAIRING_CODE_TTL_MS, PairingRequest, SESSION_TTL_MS, SessionRequest},
    console::{
        GlobalStateDirArgs, open_auth, parse_scope_arg, parse_scopes_arg, parse_ttl_arg,
        resolve_scopes,
    },
};

/// Manage pairing credentials and bearer sessions.
#[derive(Debug, clap::Parser)]
#[command(name = "auth")]
pub struct AuthCommand {
    #[command(flatten)]
    pub state: GlobalStateDirArgs,
    #[command(subcommand)]
    pub action: AuthAction,
}

#[derive(Debug, clap::Subcommand)]
pub enum AuthAction {
    /// Manage one-time pairing credentials.
    Pairing {
        #[command(subcommand)]
        action: PairingAction,
    },
    /// Manage bearer access sessions.
    Session {
        #[command(subcommand)]
        action: SessionAction,
    },
}

#[derive(Debug, clap::Subcommand)]
pub enum PairingAction {
    /// Issue a new pairing credential.
    Create {
        /// Repeatable scope flag replacing the default scopes.
        #[arg(long = "scope", value_parser = parse_scope_arg)]
        scope: Vec<String>,
        /// Space- or comma-separated scope list replacing the default scopes.
        #[arg(
            long = "scopes",
            value_parser = parse_scopes_arg,
            action = clap::ArgAction::Set,
            overrides_with = "scopes"
        )]
        scopes: Option<String>,
        /// Pairing credential TTL (e.g. `15m`, `1h`).
        #[arg(long = "ttl", value_parser = parse_ttl_arg)]
        ttl: Option<u64>,
        /// Human-readable label for the pairing credential.
        #[arg(long = "label")]
        label: Option<String>,
        /// Optional server base URL used to format a pair URL.
        #[arg(long = "base-url")]
        base_url: Option<String>,
        /// Output machine-readable JSON.
        #[arg(long = "json")]
        json: bool,
    },
    /// List active pairing credentials.
    List {
        /// Output machine-readable JSON.
        #[arg(long = "json")]
        json: bool,
    },
    /// Revoke an active pairing credential by id.
    Revoke {
        /// Pairing credential id.
        id: String,
    },
}

#[derive(Debug, clap::Subcommand)]
pub enum SessionAction {
    /// Issue a bearer access session.
    Issue {
        /// Repeatable scope flag replacing the default scopes.
        #[arg(long = "scope", value_parser = parse_scope_arg)]
        scope: Vec<String>,
        /// Space- or comma-separated scope list replacing the default scopes.
        #[arg(
            long = "scopes",
            value_parser = parse_scopes_arg,
            action = clap::ArgAction::Set,
            overrides_with = "scopes"
        )]
        scopes: Option<String>,
        /// Session TTL (e.g. `1h`, `30d`).
        #[arg(long = "ttl", value_parser = parse_ttl_arg)]
        ttl: Option<u64>,
        /// Human-readable client label.
        #[arg(long = "label")]
        label: Option<String>,
        /// Session subject.
        #[arg(long = "subject")]
        subject: Option<String>,
        /// Print only the bearer token.
        #[arg(long = "token-only")]
        token_only: bool,
        /// Output machine-readable JSON.
        #[arg(long = "json")]
        json: bool,
    },
    /// List active bearer sessions.
    List {
        /// Output machine-readable JSON.
        #[arg(long = "json")]
        json: bool,
    },
    /// Revoke an active session by session id.
    Revoke {
        /// Session id to revoke.
        id: String,
    },
}

fn pretty(value: &Value) -> String {
    format!("{}\n", serde_json::to_string_pretty(value).expect("json"))
}

fn client_text(client: &conn_contract::AuthClientMetadata) -> String {
    let device = serde_json::to_value(client.device_type)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .filter(|d| d != "unknown");
    let details: Vec<String> = [
        client.label.clone(),
        device,
        client.os.clone(),
        client.browser.clone(),
        client.ip_address.clone(),
    ]
    .into_iter()
    .flatten()
    .filter(|s| !s.is_empty())
    .collect();
    if details.is_empty() {
        "unlabeled client".into()
    } else {
        details.join(" | ")
    }
}

#[laravel::console::command]
impl AuthCommand {
    async fn handle(self, console: &mut Console) -> laravel::Result<()> {
        let state_dir = self.state.resolve().map_err(laravel::Error::msg)?;
        let action = self.action;

        let output = tokio::task::spawn_blocking(move || -> Result<String, String> {
            match action {
            AuthAction::Pairing { action } => match action {
                PairingAction::Create {
                    scope,
                    scopes,
                    ttl,
                    label,
                    base_url,
                    json,
                } => {
                    let scopes = resolve_scopes(&scope, scopes.as_deref())?;
                    let ttl_ms = ttl.unwrap_or(PAIRING_CODE_TTL_MS);
                    let issued = open_auth(&state_dir)?
                        .issue_pairing(PairingRequest {
                            scopes,
                            label,
                            ttl_ms,
                            session_ttl_ms: None,
                        })
                        .map_err(|e| e.to_string())?;
                    let pair_url = base_url.map(|base| {
                        format!("{}/pair#token={}", base.trim_end_matches('/'), issued.code)
                    });
                    if json {
                        let mut body = json!({ "id": issued.id, "credential": issued.code });
                        if let Some(label) = &issued.label {
                            body["label"] = json!(label);
                        }
                        body["scopes"] = json!(issued.scopes);
                        body["expiresAt"] = json!(iso_from_ms(issued.expires_at_ms));
                        if let Some(url) = &pair_url {
                            body["pairUrl"] = json!(url);
                        }
                        Ok(pretty(&body))
                    } else {
                        let mut lines = vec![
                            format!("Issued client pairing token {}.", issued.id),
                            format!("Token: {}", issued.code),
                        ];
                        if let Some(url) = pair_url {
                            lines.push(format!("Pair URL: {url}"));
                        }
                        lines.push(format!("Expires at: {}", iso_from_ms(issued.expires_at_ms)));
                        Ok(format!("{}\n", lines.join("\n")))
                    }
                }
                PairingAction::List { json } => {
                    let links = open_auth(&state_dir)?.pairing_links();
                    let scopes_of = |l: &conn_contract::AuthPairingLink| -> Vec<Value> {
                        match &l.permissions {
                            Some(p) => p
                                .iter()
                                .map(|s| {
                                    serde_json::to_value(s)
                                        .expect("a scope literal always serializes")
                                })
                                .collect(),
                            None => l
                                .scopes
                                .iter()
                                .map(|s| {
                                    serde_json::to_value(s)
                                        .expect("a scope literal always serializes")
                                })
                                .collect(),
                        }
                    };
                    if json {
                        let rows: Vec<Value> = links
                            .iter()
                            .map(|l| {
                                let mut row = json!({ "id": l.id });
                                if let Some(label) = &l.label {
                                    row["label"] = json!(label);
                                }
                                row["scopes"] = json!(scopes_of(l));
                                row["createdAt"] = json!(l.created_at);
                                row["expiresAt"] = json!(l.expires_at);
                                row
                            })
                            .collect();
                        Ok(pretty(&json!(rows)))
                    } else if links.is_empty() {
                        Ok("No active pairing credentials.\n".to_owned())
                    } else {
                        let blocks: Vec<String> = links
                            .iter()
                            .map(|l| {
                                let scopes: Vec<String> = scopes_of(l)
                                    .iter()
                                    .filter_map(|s| s.as_str().map(str::to_owned))
                                    .collect();
                                format!(
                                    "{}{}\n  scopes: {}\n  created: {}\n  expires: {}",
                                    l.id,
                                    l.label
                                        .as_ref()
                                        .map(|x| format!(" ({x})"))
                                        .unwrap_or_default(),
                                    scopes.join(" "),
                                    l.created_at,
                                    l.expires_at
                                )
                            })
                            .collect();
                        Ok(format!("{}\n", blocks.join("\n\n")))
                    }
                }
                PairingAction::Revoke { id } => {
                    let revoked = open_auth(&state_dir)?
                        .revoke_pairing_link(&id)
                        .map_err(|e| e.to_string())?;
                    Ok(if revoked {
                        format!("Revoked pairing credential {id}.\n")
                    } else {
                        format!("No active pairing credential found for {id}.\n")
                    })
                }
            },
            AuthAction::Session { action } => match action {
                SessionAction::Issue {
                    scope,
                    scopes,
                    ttl,
                    label,
                    subject,
                    token_only,
                    json,
                } => {
                    let scopes = resolve_scopes(&scope, scopes.as_deref())?;
                    let ttl_ms = ttl.unwrap_or(SESSION_TTL_MS);
                    let issued = open_auth(&state_dir)?
                        .issue_session(SessionRequest {
                            scopes,
                            label,
                            subject,
                            ttl_ms,
                        })
                        .map_err(|e| e.to_string())?;
                    let p = &issued.principal;
                    let client = issued.client.to_contract();
                    if token_only {
                        Ok(format!("{}\n", issued.token))
                    } else if json {
                        #[derive(serde::Serialize)]
                        #[serde(rename_all = "camelCase")]
                        struct Issued<'a> {
                            session_id: &'a str,
                            token: &'a str,
                            method: &'a str,
                            scopes: &'a [String],
                            subject: &'a str,
                            client: &'a conn_contract::AuthClientMetadata,
                            expires_at: String,
                        }
                        let body = Issued {
                            session_id: &p.session_id,
                            token: &issued.token,
                            method: "bearer-access-token",
                            scopes: &p.scopes,
                            subject: &p.subject,
                            client: &client,
                            expires_at: iso_from_ms(p.expires_at_ms),
                        };
                        let text = serde_json::to_string_pretty(&body)
                            .map_err(|e| format!("could not print the session: {e}"))?;
                        Ok(format!("{text}\n"))
                    } else {
                        Ok(format!(
                            "Issued bearer access token {}.\nScopes: {}\nToken: {}\nSubject: {}\nClient: {}\nExpires at: {}\n",
                            p.session_id,
                            p.scopes.join(" "),
                            issued.token,
                            p.subject,
                            client_text(&client),
                            iso_from_ms(p.expires_at_ms)
                        ))
                    }
                }
                SessionAction::List { json } => {
                    let sessions = open_auth(&state_dir)?.client_sessions(None);
                    if json {
                        let rows: Vec<Value> = sessions
                            .iter()
                            .map(|s| {
                                json!({
                                    "sessionId": s.session_id,
                                    "method": s.method,
                                    "scopes": s.permissions.clone().unwrap_or_default(),
                                    "subject": s.subject,
                                    "client": s.client,
                                    "connected": s.connected,
                                    "issuedAt": s.issued_at,
                                    "expiresAt": s.expires_at,
                                    "lastConnectedAt": s.last_connected_at,
                                })
                            })
                            .collect();
                        Ok(pretty(&json!(rows)))
                    } else if sessions.is_empty() {
                        Ok("No active sessions.\n".to_owned())
                    } else {
                        let blocks: Vec<String> = sessions
                            .iter()
                            .map(|s| {
                                let scopes: Vec<String> = s
                                    .permissions
                                    .iter()
                                    .flatten()
                                    .flatten()
                                    .filter_map(|x| {
                                        serde_json::to_value(x).ok()?.as_str().map(str::to_owned)
                                    })
                                    .collect();
                                format!(
                                    "{}{}\n  scopes: {}\n  method: bearer-access-token\n  subject: {}\n  client: {}\n  issued: {}\n  last connected: {}\n  expires: {}",
                                    s.session_id,
                                    if s.connected { " connected" } else { "" },
                                    scopes.join(" "),
                                    s.subject,
                                    client_text(&s.client),
                                    s.issued_at,
                                    s.last_connected_at.as_deref().unwrap_or("never"),
                                    s.expires_at
                                )
                            })
                            .collect();
                        Ok(format!("{}\n", blocks.join("\n\n")))
                    }
                }
                SessionAction::Revoke { id } => {
                    let revoked = open_auth(&state_dir)?
                        .revoke_session(None, &id)
                        .map_err(|e| e.to_string())?
                        .unwrap_or(false);
                    Ok(if revoked {
                        format!("Revoked session {id}.\n")
                    } else {
                        format!("No active session found for {id}.\n")
                    })
                }
            },
        }
        })
        .await
        .map_err(|e| laravel::Error::msg(e.to_string()))?
        .map_err(laravel::Error::msg)?;

        console.line(output.strip_suffix('\n').unwrap_or(&output));
        Ok(())
    }
}
