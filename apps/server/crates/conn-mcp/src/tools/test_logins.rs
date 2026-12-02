//! Test-login metadata for the calling agent; secrets only enter the shared secret store.

use super::{Args, Cx, ToolError, ToolResult, internal, str_arg};
use crate::ports::TestLoginsPort;
use conn_contract::{SaveTestLoginInput, TestLoginSummaryCreatedBy, from_json, to_json};
use conn_preview::relay::{
    RelayCall, RelayFailure, SECRETS_WITHHELD, SecretAccess, secrets_withheld_message,
};
use serde_json::{Value, json};

fn store<'a>(cx: &'a Cx<'_>) -> Result<&'a dyn TestLoginsPort, ToolError> {
    cx.config()
        .features
        .test_logins
        .as_deref()
        .ok_or_else(|| super::fail("capability_denied", "Test logins are not supported."))
}
pub(super) async fn save(cx: &Cx<'_>, args: &Args) -> ToolResult {
    cx.require_thread("This tool")?;
    cx.writing_caller().await?;
    cx.require_preview()?;
    let input: SaveTestLoginInput = from_json(Value::Object(args.clone())).map_err(internal)?;
    store(cx)?
        .save(input, TestLoginSummaryCreatedBy::Agent)
        .await
        .map(|s| to_json(&s))
        .map_err(ToolError::Message)
}
pub(super) async fn request(cx: &Cx<'_>, args: &Args) -> ToolResult {
    cx.require_preview()?;
    let Some(host) = host(str_arg(args, "domain").unwrap_or_default()) else {
        return Ok(json!({"items":[]}));
    };
    let list = store(cx)?.list().await.map_err(ToolError::Message)?;
    let items: Vec<_> = list.items.into_iter()
        .filter(|login| self::host(&login.url).as_deref() == Some(&host))
        .map(|login| {
            let title = if login.label.is_empty() { &login.username } else { &login.label };
            json!({"id":login.id,"title":title,"urls":[login.url],"username":login.username,"source":"test"})
        }).collect();
    Ok(json!({"items":items}))
}
fn host(value: &str) -> Option<String> {
    let value = conn_support::text::js_trim(value);
    if value.is_empty() {
        return None;
    }
    let explicit = value.split_once("://").is_some_and(|(scheme, _)| {
        let mut chars = scheme.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    });
    let parsed = url::Url::parse(&if explicit {
        value.to_owned()
    } else {
        format!("https://{value}")
    })
    .ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    Some(host.strip_prefix("www.").unwrap_or(&host).to_owned())
}

/// `STATUS_MESSAGES` (`CredentialAutofill.ts`).
fn status_message(status: &str) -> &'static str {
    match status {
        "filled" => "Filled. The value is not shown to you.",
        "denied" => "The user did not approve this fill. Do not retry unless the user asks.",
        "tab_unavailable" => {
            "The tab has no page loaded. Open the sign-in page with preview_navigate first."
        }
        "origin_mismatch" => {
            "The tab's site does not match the item's saved website, so nothing was filled. Navigate to the item's site or ask the user to fix the saved URL."
        }
        "field_not_found" => {
            "No matching input is visible on the page. Navigate to the sign-in step that shows it, or pass a CSS selector."
        }
        "not_editable" => {
            "The input cannot take this value. Passwords only go into masked password inputs."
        }
        "item_not_found" => "No login with this id. Call request_credentials first.",
        "no_value" => "This item has no value for that field.",
        "provider_unavailable" => "The password manager is unavailable.",
        _ => "The page did not accept the value.",
    }
}

fn fill_result(status: &str) -> Value {
    json!({"status": status, "message": status_message(status)})
}

/// `fill_credential` (`CredentialAutofill.fill`): checks the tab's origin against the saved
/// test login, then has the browser insert one value. Returns a status, never the value.
pub(super) async fn fill(cx: &Cx<'_>, args: &Args) -> ToolResult {
    let caller = cx.require_thread("This tool")?.clone();
    cx.writing_caller().await?;
    cx.require_preview()?;
    let Some(preview) = cx.config().features.preview.clone() else {
        return Err(ToolError::Message(
            include_str!("../preview-unavailable.txt").to_owned(),
        ));
    };
    let store = store(cx)?;
    let Ok(list) = store.list().await else {
        return Ok(json!({"status": "provider_unavailable",
            "message": "Conn could not read or save its test logins."}));
    };
    let item = str_arg(args, "itemId").unwrap_or_default();
    let Some(login) = list.items.into_iter().find(|login| login.id == item) else {
        return Ok(fill_result("item_not_found"));
    };
    // A desktop tab of the thread serves the fill, as it serves every other browser call (see
    // `conn_preview::relay`); the server's own browser only when no desktop tab does.
    let environment = cx.config().environment_id.clone();
    let relay = |operation: &'static str, input: Value, tab: Option<String>| {
        let (preview, caller, environment) = (&preview, &caller, &environment);
        async move {
            preview
                .relay(RelayCall {
                    environment_id: environment,
                    thread: &caller.thread_id,
                    agent: &caller.provider_session_id,
                    operation,
                    input,
                    tab: tab.as_deref(),
                    timeout_ms: None,
                    update_current_tab: operation != "status",
                    desktop_default: true,
                })
                .await
        }
    };
    let desktop = relay(
        "status",
        json!({}),
        str_arg(args, "tabId").map(str::to_owned),
    )
    .await;
    let on_desktop = desktop.is_some();
    let page = match desktop {
        Some(Ok(relayed)) => relayed.value,
        Some(Err(_)) => return Ok(fill_result("tab_unavailable")),
        None => preview.status(
            &caller.thread_id,
            &caller.provider_session_id,
            str_arg(args, "tabId"),
        ),
    };
    let (Some(url), Some(tab)) = (
        page["url"].as_str().filter(|u| !u.is_empty()),
        page["tabId"].as_str().filter(|t| !t.is_empty()),
    ) else {
        return Ok(fill_result("tab_unavailable"));
    };
    if page["available"] != true {
        return Ok(fill_result("tab_unavailable"));
    }
    // A desktop gets the value only when its own session may read test logins; refuse before
    // the secret is read. The relay checks again when it sends the fill.
    if on_desktop
        && let Some(host) = preview.desktop_tab(&environment, &caller.thread_id, tab)
        && host.secrets == SecretAccess::Withheld
    {
        return Err(super::fail(
            "capability_denied",
            secrets_withheld_message(&host.device),
        ));
    }
    let saved = vec![login.url.clone()];
    let Some(origin) = origin::matching_origin(&saved, url) else {
        let hosts = origin::parse_saved_url(&login.url)
            .map(|target| target.host)
            .unwrap_or_else(|| "no website".to_owned());
        return Ok(json!({"status": "origin_mismatch",
            "message": format!("{} Saved for: {hosts}.", status_message("origin_mismatch"))}));
    };
    let field = str_arg(args, "field").unwrap_or_default();
    let expression = conn_preview::credential_field_expression(field, str_arg(args, "selector"))
        .map_err(|error| ToolError::Message(error.to_string()))?;
    let value = match field {
        "username" => Some(login.username.clone()),
        _ => match store.reveal(&login.id).await {
            Ok(secrets) if field == "otp" => secrets
                .otp_secret
                .as_deref()
                .and_then(|secret| store.totp_code(secret, conn_support::time::now_ms())),
            Ok(secrets) => Some(secrets.password),
            Err(error) => {
                return Ok(json!({"status": "provider_unavailable", "message": error}));
            }
        },
    };
    let Some(value) = value.filter(|v| !v.is_empty()) else {
        return Ok(fill_result("no_value"));
    };
    let input = json!({"initiator": "agent", "field": field, "expectedOrigin": origin,
        "fieldExpression": expression, "value": value});
    let filled = if on_desktop {
        match relay("credentialFill", input, Some(tab.to_owned())).await {
            Some(Ok(relayed)) => relayed.value,
            Some(Err(RelayFailure { tag, message })) if tag == SECRETS_WITHHELD => {
                return Err(super::fail("capability_denied", message));
            }
            Some(Err(_)) | None => return Ok(fill_result("tab_unavailable")),
        }
    } else {
        let mut input = input;
        input["tabId"] = json!(tab);
        preview
            .invoke(
                &caller.thread_id,
                &caller.provider_session_id,
                "credentialFill",
                input,
            )
            .await
            .map_err(|error| ToolError::Message(error.to_string()))?
    };
    let status = filled["status"].as_str().unwrap_or("insert_failed");
    Ok(fill_result(status))
}

/// Which saved test-login URLs may fill which browser origins (`credentials/credentialOrigin.ts`).
mod origin {
    fn development_host(host: &str) -> bool {
        let lower = host.to_ascii_lowercase();
        if lower == "localhost"
            || lower == "[::1]"
            || lower.ends_with(".localhost")
            || lower.ends_with(".test")
        {
            return true;
        }
        let mut parts = lower.split('.');
        parts.next() == Some("127")
            && parts.clone().count() == 3
            && parts.all(|p| (1..=3).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
    }

    fn strip_www(host: &str) -> &str {
        match host.get(..4) {
            Some(prefix) if prefix.eq_ignore_ascii_case("www.") => host.get(4..).unwrap_or(host),
            _ => host,
        }
    }

    pub(super) struct SavedTarget {
        pub(super) host: String,
        pub(super) port: Option<u16>,
        pub(super) schemes: Vec<&'static str>,
    }

    fn explicit_scheme(text: &str) -> bool {
        let Some((scheme, _)) = text.split_once("://") else {
            return false;
        };
        let mut chars = scheme.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    }

    pub(super) fn parse_saved_url(saved: &str) -> Option<SavedTarget> {
        let trimmed = conn_support::text::js_trim(saved);
        if trimmed.is_empty() {
            return None;
        }
        let explicit = explicit_scheme(trimmed);
        let url = url::Url::parse(&if explicit {
            trimmed.to_owned()
        } else {
            format!("https://{trimmed}")
        })
        .ok()?;
        let scheme: &'static str = match url.scheme() {
            "https" => "https",
            "http" => "http",
            _ => return None,
        };
        let hostname = url.host_str().filter(|h| !h.is_empty())?;
        let mut schemes = vec![scheme];
        if !explicit && development_host(hostname) && scheme != "http" {
            schemes.push("http");
        }
        Some(SavedTarget {
            host: strip_www(&hostname.to_lowercase()).to_owned(),
            port: url.port(),
            schemes,
        })
    }

    fn default_port(scheme: &str) -> u16 {
        if scheme == "http" { 80 } else { 443 }
    }

    pub(super) fn matching_origin(saved_urls: &[String], tab_url: &str) -> Option<String> {
        let tab = url::Url::parse(tab_url).ok()?;
        let scheme = match tab.scheme() {
            "https" => "https",
            "http" => "http",
            _ => return None,
        };
        let host = strip_www(&tab.host_str()?.to_lowercase()).to_owned();
        let port = tab.port().unwrap_or_else(|| default_port(scheme));
        saved_urls.iter().find_map(|saved| {
            let target = parse_saved_url(saved)?;
            (target.schemes.contains(&scheme)
                && target.host == host
                && target.port.unwrap_or_else(|| default_port(scheme)) == port)
                .then(|| tab.origin().ascii_serialization())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bare_host_with_scheme_in_query_matches() {
        assert_eq!(
            host("myapp.test/login?next=https://myapp.test").as_deref(),
            Some("myapp.test")
        );
        assert_eq!(
            host("myapp.test/#https://myapp.test").as_deref(),
            Some("myapp.test")
        );
        assert_eq!(
            host("HTTPS://WWW.myapp.test/login").as_deref(),
            Some("myapp.test")
        );
        assert_eq!(host("ftp://myapp.test"), None);
        assert_eq!(host("\u{0085}myapp.test"), None);
    }
}
