//! Settings secrets in the T3 server's secret store (`apps/server/src/settingsSecrets.ts`,
//! `serverSettings.ts`): `settings.json` holds `••••••` where a secret is saved (a sensitive
//! environment variable holds `""` and `valueRedacted: true`), and the value lives in
//! `<state>/secrets/<name>.bin`. The names, when a value moves, and what a client sees follow
//! the T3 server, so either server reads the other's state.
//!
//! Nothing here logs a value; errors name the secret, never its value.

use std::{io, path::Path};

use serde_json::{Map, Value, json};

use super::SECRET_REDACTED;
use super::generated::{
    CLOUD_SPEECH, EAS_DEVICE_HOST, PROVIDER_CONFIG, SECRET_PROVIDER_KINDS, SIMLOCK_DEVICE_HOST,
    SOURCE_CONTROL_HOST, TEXT_GENERATOR, USAGE_LIMIT_SOURCE,
};
use conn_support::secret_store;

/// The start of every store name a settings secret gets here: the namers in [`walk`], the
/// environment slots and the retired host names. Other features keep their own entries in the
/// same folder (`test-logins`, `secret-request-…`, `peer-link-…`, signing keys); a settings
/// save never changes those.
const NAME_PREFIXES: &[&str] = &[
    "voice-cloud-",
    "provider-config-",
    "provider-env-",
    "source-control-",
    "usage-limit-source-",
    "text-generator-",
    "device-host-",
    "simlock-device-host-",
    "github-token-",
    "bitbucket-access-token",
    "bitbucket-api-token",
];

/// Whether `name` is a store name a settings save can write or remove.
pub(super) fn is_settings_secret(name: &str) -> bool {
    NAME_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
}

/// A field secret (in a group's config) or a provider instance's environment variable.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Field,
    Environment,
}

/// One secret slot as `mapSettingsSecrets` sees it.
pub(super) struct Secret {
    /// The store name, `<name>.bin`. Not secret.
    pub name: String,
    pub kind: Kind,
    pub value: String,
    /// The slot says "saved" (`••••••`, or `valueRedacted`), not a value.
    pub redacted: bool,
    pub sensitive: bool,
}

/// What a slot holds after a map: a value, or the saved marker.
pub(super) struct Mapped {
    pub value: String,
    pub redacted: bool,
}

impl Mapped {
    fn keep(secret: &Secret) -> Self {
        Self {
            value: secret.value.clone(),
            redacted: secret.redacted,
        }
    }
}

fn encode(text: &str) -> String {
    conn_support::base64::url_encode(text.as_bytes())
}

/// The secret store takes names of at most 200 bytes (`secret_store`). A longer slot name, as a
/// 64-character instance id with a 128-character variable name gives, is stored under its
/// first 100 characters and its SHA-256; every name that fits keeps its T3 form.
fn bounded(name: String) -> String {
    const STORE_NAME_MAX: usize = 200;
    if name.len() <= STORE_NAME_MAX {
        return name;
    }
    let head: String = name.chars().take(100).collect();
    format!(
        "{head}-{}",
        conn_support::hex::hex(&conn_support::hmac::sha256(name.as_bytes()))
    )
}

fn host_suffix(host: Option<&str>) -> String {
    host.map(|h| format!("-{}", encode(h))).unwrap_or_default()
}

fn listed(
    table: &'static [(&'static str, &'static [&'static str])],
    name: &str,
) -> &'static [&'static str] {
    table
        .iter()
        .find(|(n, _)| *n == name)
        .map_or(&[], |(_, fields)| *fields)
}

/// The secret fields of a provider driver's `config` (`PROVIDER_CONFIG`).
pub(super) fn provider_secret_fields(driver: &str) -> &'static [&'static str] {
    listed(PROVIDER_CONFIG, driver)
}

/// `{ provider, reference }`: a secret kept by a secret provider, not a secret itself.
pub(super) fn is_secret_reference(value: &Value) -> bool {
    value.get("provider").is_some_and(Value::is_string)
        && value.get("reference").is_some_and(Value::is_string)
}

/// Names a group's slot from the field and, for a field that maps server hosts to secrets,
/// the host (trimmed, lowercase).
type Namer<'a> = &'a dyn Fn(&str, Option<&str>) -> String;

/// What [`walk`] visits.
enum Visit<'a> {
    /// A group's fields, its secret fields, and the namer of its slots.
    Group(
        &'a mut Map<String, Value>,
        &'static [&'static str],
        Namer<'a>,
    ),
    /// A provider instance's id and its environment variables.
    Environment(&'a str, &'a mut Vec<Value>),
}

/// Every field group and every provider environment, as `mapSecretFieldGroups` walks them,
/// with the T3 server's store name for each slot.
fn walk(settings: &mut Map<String, Value>, visit: &mut dyn FnMut(Visit<'_>)) {
    for (name, value) in settings.iter_mut() {
        match (name.as_str(), value) {
            ("cloudSpeechCredentials", Value::Object(fields)) => {
                visit(Visit::Group(fields, CLOUD_SPEECH, &|field, _| {
                    format!("voice-cloud-{field}")
                }));
            }
            ("providerInstances", Value::Object(instances)) => {
                for (id, instance) in instances.iter_mut() {
                    let Value::Object(instance) = instance else {
                        continue;
                    };
                    // Trimmed, as the contract decodes `driver`: a padded driver keeps its
                    // secret fields.
                    let driver = super::contract_trim(
                        instance
                            .get("driver")
                            .and_then(Value::as_str)
                            .unwrap_or_default(),
                    )
                    .to_owned();
                    if let Some(Value::Object(config)) = instance.get_mut("config") {
                        visit(Visit::Group(
                            config,
                            listed(PROVIDER_CONFIG, &driver),
                            &|field, host| {
                                format!(
                                    "provider-config-{}-{}-{}{}",
                                    encode(id),
                                    encode(&driver),
                                    encode(field),
                                    host_suffix(host)
                                )
                            },
                        ));
                    }
                    if let Some(Value::Array(variables)) = instance.get_mut("environment") {
                        visit(Visit::Environment(id, variables));
                    }
                }
            }
            ("sourceControlHosts", Value::Object(hosts)) => {
                for (kind, fields) in hosts.iter_mut() {
                    if let Value::Object(fields) = fields {
                        visit(Visit::Group(
                            fields,
                            listed(SOURCE_CONTROL_HOST, kind),
                            &|field, host| {
                                format!(
                                    "source-control-{}-{}{}",
                                    encode(kind),
                                    encode(field),
                                    host_suffix(host)
                                )
                            },
                        ));
                    }
                }
            }
            ("usageLimitSources", Value::Object(entries)) => {
                for (id, fields) in entries.iter_mut() {
                    if let Value::Object(fields) = fields {
                        visit(Visit::Group(fields, USAGE_LIMIT_SOURCE, &|field, host| {
                            if field == "managementKey" && host.is_none() {
                                format!("usage-limit-source-{}", encode(id))
                            } else {
                                format!(
                                    "usage-limit-source-{}-{}{}",
                                    encode(id),
                                    encode(field),
                                    host_suffix(host)
                                )
                            }
                        }));
                    }
                }
            }
            ("textGenerators", Value::Object(entries)) => {
                for (id, fields) in entries.iter_mut() {
                    if let Value::Object(fields) = fields {
                        visit(Visit::Group(fields, TEXT_GENERATOR, &|field, host| {
                            format!(
                                "text-generator-{}-{}{}",
                                encode(id),
                                encode(field),
                                host_suffix(host)
                            )
                        }));
                    }
                }
            }
            (list @ ("easDeviceHosts" | "simlockDeviceHosts"), Value::Array(hosts)) => {
                // Its own prefix: an EAS and a Simlock host may share an id.
                let (fields_of, prefix) = if list == "easDeviceHosts" {
                    (EAS_DEVICE_HOST, "device-host")
                } else {
                    (SIMLOCK_DEVICE_HOST, "simlock-device-host")
                };
                for fields in hosts.iter_mut() {
                    if let Value::Object(fields) = fields {
                        let id = fields
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        visit(Visit::Group(fields, fields_of, &|field, host| {
                            format!(
                                "{prefix}-{}-{}{}",
                                encode(&id),
                                encode(field),
                                host_suffix(host)
                            )
                        }));
                    }
                }
            }
            _ => {}
        }
    }
}

/// `mapSettingsSecrets`: maps every literal secret (field values per server host, and each
/// provider environment variable). References to a secret provider stay as they are. A
/// mapped slot that is `redacted` holds the marker.
pub(super) fn map_secrets(settings: &mut Map<String, Value>, f: &mut dyn FnMut(&Secret) -> Mapped) {
    walk(settings, &mut |visit| match visit {
        Visit::Group(fields, secret_fields, name) => {
            for field in secret_fields {
                let Some(slot) = fields.get_mut(*field) else {
                    continue;
                };
                let mut one = |host: Option<&str>, value: &str| {
                    let mapped = f(&Secret {
                        name: bounded(name(field, host)),
                        kind: Kind::Field,
                        value: value.to_owned(),
                        redacted: value == SECRET_REDACTED,
                        sensitive: true,
                    });
                    json!(if mapped.redacted {
                        SECRET_REDACTED.to_owned()
                    } else {
                        mapped.value
                    })
                };
                if is_secret_reference(slot) {
                    continue;
                }
                match slot {
                    Value::String(value) => {
                        let value = value.clone();
                        *slot = one(None, &value);
                    }
                    Value::Object(hosts) => {
                        // `writeSecretFieldValues`: references keep their place, string
                        // values are mapped, other entries drop; hosts are trimmed, lowercase.
                        let mut next = Map::new();
                        for (host, entry) in hosts.iter() {
                            let host = host.trim().to_lowercase();
                            match entry {
                                Value::String(value) => {
                                    let mapped = one(Some(&host), value);
                                    next.insert(host, mapped);
                                }
                                entry if is_secret_reference(entry) => {
                                    next.insert(host, entry.clone());
                                }
                                _ => {}
                            }
                        }
                        *hosts = next;
                    }
                    _ => {}
                }
            }
        }
        Visit::Environment(id, variables) => {
            for variable in variables.iter_mut() {
                let Value::Object(variable) = variable else {
                    continue;
                };
                let value_redacted = variable.remove("valueRedacted") == Some(Value::Bool(true));
                let value = variable.get("value").cloned().unwrap_or(Value::Null);
                if is_secret_reference(&value) {
                    continue;
                }
                let name = variable
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mapped = f(&Secret {
                    name: bounded(format!("provider-env-{}-{}", encode(id), encode(name))),
                    kind: Kind::Environment,
                    value: value.as_str().unwrap_or_default().to_owned(),
                    redacted: value_redacted,
                    sensitive: variable.get("sensitive") == Some(&Value::Bool(true)),
                });
                variable.insert("value".into(), json!(mapped.value));
                if mapped.redacted {
                    variable.insert("valueRedacted".into(), json!(true));
                }
            }
        }
    });
}

/// `mapSettingsSecretValues`: maps each value a secret field holds, literal or reference,
/// with its slot's name. Environment variables stay as they are.
pub(super) fn map_field_values(
    settings: &mut Map<String, Value>,
    f: &mut dyn FnMut(&Value, &str) -> Option<Value>,
) {
    walk(settings, &mut |visit| {
        let Visit::Group(fields, secret_fields, name) = visit else {
            return;
        };
        {
            for field in secret_fields {
                let Some(slot) = fields.get_mut(*field) else {
                    continue;
                };
                let mut one = |value: &mut Value, host: Option<&str>| {
                    if (value.is_string() || is_secret_reference(value))
                        && let Some(next) = f(value, &bounded(name(field, host)))
                    {
                        *value = next;
                    }
                };
                match slot {
                    Value::Object(_) if !is_secret_reference(slot) => {
                        if let Value::Object(hosts) = slot {
                            for (host, entry) in hosts.iter_mut() {
                                one(entry, Some(&host.trim().to_lowercase()));
                            }
                        }
                    }
                    _ => one(slot, None),
                }
            }
        }
    });
}

/// `withEchoedSecretReferences`: a client shown a reference as `••••••` sends the marker
/// back; the slot keeps its reference.
pub(super) fn restore_echoed_references(
    current: &Map<String, Value>,
    next: &mut Map<String, Value>,
) {
    let mut references: Vec<(String, Value)> = Vec::new();
    let mut current = current.clone();
    map_field_values(&mut current, &mut |value, name| {
        if is_secret_reference(value) {
            references.push((name.to_owned(), value.clone()));
        }
        None
    });
    if references.is_empty() {
        return;
    }
    map_field_values(next, &mut |value, name| {
        if value != SECRET_REDACTED {
            return None;
        }
        references
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, reference)| reference.clone())
    });
}

/// `withoutRedirectedSecrets`: a save that changes where an entry sends its secret and keeps
/// that secret (the marker, or the same reference) clears it, so a caller cannot send a saved
/// secret to an address of its choice. A secret typed in the same save is kept.
pub(super) fn without_redirected_secrets(
    current: &Map<String, Value>,
    next: &mut Map<String, Value>,
) {
    let entry = |section: &str, id: &str| {
        current
            .get(section)
            .and_then(|entries| entries.get(id))
            .and_then(Value::as_object)
    };
    if let Some(Value::Object(instances)) = next.get_mut("providerInstances") {
        for (id, instance) in instances.iter_mut() {
            let Some(previous) = entry("providerInstances", id) else {
                continue;
            };
            let opencode = |i: &Map<String, Value>| i.get("driver") == Some(&json!("opencode"));
            if let Value::Object(instance) = instance
                && opencode(instance)
                && opencode(previous)
                && let Some(Value::Object(config)) = instance.get_mut("config")
            {
                let before = previous.get("config").and_then(Value::as_object);
                rebound(config, before, "serverPassword", "serverUrl");
            }
        }
    }
    for (section, secret, url) in [
        ("usageLimitSources", "managementKey", "url"),
        ("textGenerators", "apiKey", "baseUrl"),
    ] {
        if let Some(Value::Object(entries)) = next.get_mut(section) {
            for (id, value) in entries.iter_mut() {
                if let Value::Object(value) = value {
                    rebound(value, entry(section, id), secret, url);
                }
            }
        }
    }
    let previous_hosts: Vec<&Map<String, Value>> = current
        .get("simlockDeviceHosts")
        .and_then(Value::as_array)
        .map(|hosts| hosts.iter().filter_map(Value::as_object).collect())
        .unwrap_or_default();
    if let Some(Value::Array(hosts)) = next.get_mut("simlockDeviceHosts") {
        for host in hosts.iter_mut().filter_map(Value::as_object_mut) {
            let Some(id) = host.get("id").and_then(Value::as_str) else {
                continue;
            };
            let previous = previous_hosts
                .iter()
                .find(|h| h.get("id").and_then(Value::as_str) == Some(id))
                .copied();
            rebound(host, previous, "agentToken", "gatewayUrl");
        }
    }
}

fn rebound(
    entry: &mut Map<String, Value>,
    previous: Option<&Map<String, Value>>,
    secret: &str,
    url: &str,
) {
    let Some(previous) = previous else {
        return;
    };
    if destination(previous.get(url)) != destination(entry.get(url))
        && kept_secret(entry.get(secret), previous.get(secret))
    {
        entry.insert(secret.to_owned(), Value::String(String::new()));
    }
}

/// The slot keeps the saved secret: the marker, or the reference that was saved.
fn kept_secret(next: Option<&Value>, saved: Option<&Value>) -> bool {
    match (next, saved) {
        (Some(Value::String(marker)), _) => marker == SECRET_REDACTED,
        (Some(next), Some(saved)) if is_secret_reference(next) && is_secret_reference(saved) => {
            next.get("provider") == saved.get("provider")
                && next.get("reference") == saved.get("reference")
        }
        _ => false,
    }
}

/// Where a URL sends a request, as the WHATWG parser sees it, without trailing slashes in the
/// path. A value that does not parse compares as it is. Upstream decodes these fields as
/// trimmed strings with `""` as the default, so a missing, empty or blank URL is one address.
fn destination(value: Option<&Value>) -> Option<Value> {
    if let Some(Value::String(raw)) = value {
        let raw = raw.trim();
        if raw.is_empty() {
            return None;
        }
        if let Ok(mut parsed) = url::Url::parse(raw) {
            let path = parsed.path().trim_end_matches('/').to_owned();
            parsed.set_path(&path);
            return Some(Value::String(parsed.into()));
        }
        return Some(Value::String(raw.to_owned()));
    }
    value.cloned()
}

/// A secret field that holds a number, a boolean or a list (a hand edit) shows the marker
/// (`redact`) but has nothing in the store. A marker echoed back for it keeps that value, so a
/// round trip through a client never erases it.
pub(super) fn restore_echoed_unstored(current: &Map<String, Value>, next: &mut Map<String, Value>) {
    let mut unstored: Vec<(String, Value)> = Vec::new();
    let mut scratch = current.clone();
    walk(&mut scratch, &mut |visit| {
        if let Visit::Group(fields, secret_fields, name) = visit {
            for field in secret_fields {
                if let Some(slot) = fields.get(*field)
                    && matches!(slot, Value::Number(_) | Value::Bool(_) | Value::Array(_))
                {
                    unstored.push((bounded(name(field, None)), slot.clone()));
                }
            }
        }
    });
    if unstored.is_empty() {
        return;
    }
    walk(next, &mut |visit| {
        if let Visit::Group(fields, secret_fields, name) = visit {
            for field in secret_fields {
                if let Some(slot) = fields.get_mut(*field)
                    && *slot == SECRET_REDACTED
                    && let Some((_, value)) = unstored
                        .iter()
                        .find(|(n, _)| *n == bounded(name(field, None)))
                {
                    *slot = value.clone();
                }
            }
        }
    });
}

/// `redactServerSettingsForClient` for a client without `secretReferences`: a saved
/// secret shows `••••••`, a sensitive variable shows `""` with `valueRedacted`, and a
/// reference shows the marker.
pub(super) fn redact(settings: &mut Map<String, Value>) {
    super::retain_supported_hosts(settings);
    // A secret field holding a number, a boolean or a list (a hand edit) is no shape the
    // maps below touch: it shows the marker, never its value.
    walk(settings, &mut |visit| {
        if let Visit::Group(fields, secret_fields, _) = visit {
            for field in secret_fields {
                if let Some(slot) = fields.get_mut(*field)
                    && matches!(slot, Value::Number(_) | Value::Bool(_) | Value::Array(_))
                {
                    *slot = json!(SECRET_REDACTED);
                }
            }
        }
    });
    map_secrets(settings, &mut |secret| {
        if secret.sensitive {
            Mapped {
                value: String::new(),
                redacted: secret.redacted || !secret.value.is_empty(),
            }
        } else {
            Mapped {
                value: secret.value.clone(),
                redacted: false,
            }
        }
    });
    map_field_values(settings, &mut |value, _| {
        is_secret_reference(value).then(|| json!(SECRET_REDACTED))
    });
    // `withoutUnknownSecretProviderConfigs`: a kind this server does not know shows no config.
    if let Some(Value::Object(providers)) = settings.get_mut("secretProviders") {
        for entry in providers.values_mut() {
            let known = entry
                .get("kind")
                .and_then(Value::as_str)
                .is_some_and(|kind| SECRET_PROVIDER_KINDS.contains(&kind));
            if !known && let Value::Object(entry) = entry {
                entry.remove("config");
            }
        }
    }
}

/// A change to the store that a save makes.
pub(super) struct Change {
    pub name: String,
    /// The value to write; `None` removes the secret.
    pub write: Option<Vec<u8>>,
}

impl std::fmt::Debug for Change {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Change")
            .field("name", &self.name)
            .field("write", &self.write.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// `persistSettingsSecrets`: turns `next` (the file form after a patch) into what the file
/// stores, and lists the store changes. A new value moves to the store and the slot holds the
/// marker; a marker keeps the stored value (and moves an inline value `current` still has); an
/// empty or non-sensitive slot removes its stored value; a slot that is gone removes its value.
pub(super) fn persist(current: &Map<String, Value>, next: &mut Map<String, Value>) -> Vec<Change> {
    let mut previous: Vec<String> = Vec::new();
    let mut inline: Vec<(String, String)> = Vec::new();
    let mut scratch = current.clone();
    map_secrets(&mut scratch, &mut |secret| {
        if secret.sensitive {
            previous.push(secret.name.clone());
            if !secret.redacted && !secret.value.is_empty() {
                inline.push((secret.name.clone(), secret.value.clone()));
            }
        }
        Mapped::keep(secret)
    });
    restore_echoed_references(current, next);
    without_redirected_secrets(current, next);
    restore_echoed_unstored(current, next);
    let mut changes: Vec<Change> = Vec::new();
    let mut next_names: Vec<String> = Vec::new();
    let mut kept: Vec<String> = Vec::new();
    let mut written: Vec<String> = Vec::new();
    let mut inline_writes: Vec<Change> = Vec::new();
    map_secrets(next, &mut |secret| {
        if !secret.sensitive {
            changes.push(Change {
                name: secret.name.clone(),
                write: None,
            });
            return Mapped {
                value: secret.value.clone(),
                redacted: false,
            };
        }
        if secret.redacted {
            kept.push(secret.name.clone());
            next_names.push(secret.name.clone());
            if let Some((_, value)) = inline.iter().find(|(n, _)| *n == secret.name)
                && !inline_writes.iter().any(|c| c.name == secret.name)
            {
                inline_writes.push(Change {
                    name: secret.name.clone(),
                    write: Some(value.as_bytes().to_vec()),
                });
            }
            return Mapped {
                value: String::new(),
                redacted: true,
            };
        }
        if secret.value.is_empty() {
            changes.push(Change {
                name: secret.name.clone(),
                write: None,
            });
            return Mapped {
                value: String::new(),
                redacted: false,
            };
        }
        next_names.push(secret.name.clone());
        written.push(secret.name.clone());
        changes.push(Change {
            name: secret.name.clone(),
            write: Some(secret.value.as_bytes().to_vec()),
        });
        Mapped {
            value: String::new(),
            redacted: true,
        }
    });
    // A legacy inline value moves to the store only when no slot in this save replaces it.
    changes.extend(
        inline_writes
            .into_iter()
            .filter(|change| !written.contains(&change.name)),
    );
    for name in previous {
        if next_names.contains(&name) || changes.iter().any(|c| c.name == name) {
            continue;
        }
        changes.push(Change { name, write: None });
    }
    // A redacted slot still claims its stored secret, so a duplicate slot must not remove it.
    changes.retain(|change| change.write.is_some() || !kept.contains(&change.name));
    changes
}

/// Applies `changes` in order. On a failure, every change made so far is undone (the old
/// value written back, or removed), and the error names the operation and the secret.
pub(super) fn apply(dir: &Path, changes: &[Change]) -> Result<Undo, (&'static str, io::Error)> {
    let mut undo = Undo(Vec::new());
    for change in changes {
        let previous = match secret_store::read(dir, &change.name) {
            Ok(previous) => previous,
            Err(error) => {
                undo.run(dir);
                return Err(("read-secret", error));
            }
        };
        undo.0.push(Change {
            name: change.name.clone(),
            write: previous,
        });
        let (operation, result) = match &change.write {
            Some(value) => (
                "write-secret",
                secret_store::write(dir, &change.name, value),
            ),
            None => ("remove-secret", secret_store::remove(dir, &change.name)),
        };
        if let Err(error) = result {
            undo.run(dir);
            return Err((operation, error));
        }
    }
    Ok(undo)
}

/// What [`apply`] changed, to undo when the settings file cannot be written after it.
pub(super) struct Undo(Vec<Change>);

impl Undo {
    pub(super) fn run(self, dir: &Path) {
        for change in self.0.into_iter().rev() {
            let result = match &change.write {
                Some(value) => secret_store::write(dir, &change.name, value),
                None => secret_store::remove(dir, &change.name),
            };
            if result.is_err() {
                eprintln!(
                    "conn-server: failed to roll back settings secret {}",
                    change.name
                );
            }
        }
    }
}

/// Retired top-level source control objects (`LegacyProviderSettingsJson`); no client sees them.
pub(super) const RETIRED_HOST_KEYS: [&str; 2] = ["github", "bitbucket"];

/// `migrateLegacySourceControlSettings`: the retired `github` and `bitbucket` objects become
/// `sourceControlHosts` entries (unless one is set) and their saved secrets move to the new
/// names. Only when every copy succeeds; then the retired keys go. Returns the old secret
/// names to remove once the file is written, or `None` when the file has to stay as it is.
pub(super) fn move_legacy_hosts(
    dir: &Path,
    settings: &mut Map<String, Value>,
) -> Option<Vec<String>> {
    let mut hosts: Vec<(&str, Value)> = Vec::new();
    let mut moves: Vec<(String, String)> = Vec::new();
    // Inline Bitbucket tokens, which the generated host table does not list:
    // (field, store name, value).
    let mut inline: Vec<(&str, String, String)> = Vec::new();
    for kind in RETIRED_HOST_KEYS {
        let Some(legacy) = settings.get(kind).filter(|v| v.is_object()) else {
            continue;
        };
        if settings
            .get("sourceControlHosts")
            .and_then(|h| h.get(kind))
            .is_some()
        {
            continue;
        }
        let saved = |value: &Value| value.as_str() == Some(SECRET_REDACTED);
        let new_name = |field: &str, host: Option<&str>| {
            let host = host.map(|h| h.trim().to_lowercase());
            format!(
                "source-control-{}-{}{}",
                encode(kind),
                encode(field),
                host_suffix(host.as_deref())
            )
        };
        if kind == "bitbucket" {
            for (field, from) in [
                ("accessToken", "bitbucket-access-token"),
                ("apiToken", "bitbucket-api-token"),
            ] {
                match legacy.get(field) {
                    Some(value) if saved(value) => {
                        moves.push((from.to_owned(), new_name(field, None)));
                    }
                    Some(Value::String(value)) if !value.is_empty() => {
                        inline.push((field, new_name(field, None), value.clone()));
                    }
                    _ => {}
                }
            }
        } else if let Some(Value::Object(tokens)) = legacy.get("tokens") {
            for (host, value) in tokens {
                if saved(value) {
                    let from = format!("github-token-{}", encode(&host.trim().to_lowercase()));
                    moves.push((from, new_name("tokens", Some(host))));
                }
            }
        }
        hosts.push((kind, legacy.clone()));
    }
    if !RETIRED_HOST_KEYS
        .iter()
        .any(|key| settings.contains_key(*key))
    {
        return None;
    }
    for (from, to) in &moves {
        let copied = match secret_store::read(dir, from) {
            Ok(Some(value)) => secret_store::write(dir, to, &value),
            Ok(None) => Ok(()),
            Err(error) => Err(error),
        };
        if copied.is_err() {
            eprintln!("conn-server: failed to copy a source control secret to its new name ({to})");
            return None;
        }
    }
    for (_, name, value) in &inline {
        if secret_store::write(dir, name, value.as_bytes()).is_err() {
            eprintln!(
                "conn-server: failed to move a source control secret into the store ({name})"
            );
            return None;
        }
    }
    let target = super::ensure_object(settings.entry("sourceControlHosts").or_insert(Value::Null));
    for (kind, mut legacy) in hosts {
        if kind == "bitbucket"
            && let Value::Object(fields) = &mut legacy
        {
            for (field, _, _) in &inline {
                fields.insert((*field).to_owned(), json!(SECRET_REDACTED));
            }
        }
        target.insert(kind.to_owned(), legacy);
    }
    for kind in RETIRED_HOST_KEYS {
        settings.remove(kind);
    }
    Some(moves.into_iter().map(|(from, _)| from).collect())
}

/// `moveInlineSettingsSecrets`, at start: each field secret held in the file moves to the
/// store and the slot holds the marker. A value that cannot be stored stays inline. Returns
/// whether any moved.
pub(super) fn move_inline(dir: &Path, settings: &mut Map<String, Value>) -> bool {
    let mut pending: Vec<(String, String)> = Vec::new();
    let mut scratch = settings.clone();
    map_secrets(&mut scratch, &mut |secret| {
        if secret.kind == Kind::Field && !secret.redacted && !secret.value.is_empty() {
            pending.push((secret.name.clone(), secret.value.clone()));
        }
        Mapped::keep(secret)
    });
    let mut moved: Vec<String> = Vec::new();
    for (name, value) in pending {
        match secret_store::write(dir, &name, value.as_bytes()) {
            Ok(()) => moved.push(name),
            Err(_) => eprintln!(
                "conn-server: failed to move a settings secret into the secret store ({name})"
            ),
        }
    }
    if moved.is_empty() {
        return false;
    }
    map_secrets(settings, &mut |secret| {
        if moved.contains(&secret.name) {
            Mapped {
                value: String::new(),
                redacted: true,
            }
        } else {
            Mapped::keep(secret)
        }
    });
    true
}

/// `materializeSettingsSecrets`: the settings with each saved secret read from the store (a
/// missing file reads as `""`). A variable keeps `valueRedacted` beside its value, as in T3.
pub(super) fn materialize(
    dir: &Path,
    settings: &Map<String, Value>,
) -> Result<Map<String, Value>, (String, io::Error)> {
    let mut wanted: Vec<String> = Vec::new();
    let mut scratch = settings.clone();
    map_secrets(&mut scratch, &mut |secret| {
        if secret.sensitive && secret.redacted && !wanted.contains(&secret.name) {
            wanted.push(secret.name.clone());
        }
        Mapped::keep(secret)
    });
    let mut stored: Vec<(String, String)> = Vec::with_capacity(wanted.len());
    for name in wanted {
        match secret_store::read(dir, &name) {
            Ok(bytes) => {
                let value = bytes
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default();
                stored.push((name, value));
            }
            Err(error) => return Err((name, error)),
        }
    }
    let mut materialized = settings.clone();
    map_secrets(&mut materialized, &mut |secret| {
        let use_store = secret.sensitive && secret.redacted;
        Mapped {
            value: if use_store {
                stored
                    .iter()
                    .find(|(n, _)| *n == secret.name)
                    .map(|(_, v)| v.clone())
                    .unwrap_or_default()
            } else {
                secret.value.clone()
            },
            redacted: use_store && secret.kind == Kind::Environment,
        }
    });
    Ok(materialized)
}
