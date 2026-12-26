//! Thread group wire fields and grouping rules (T3 Code, MIT).
use crate::{codec::trimmed_nonempty, event_bus::EventBus};
use chrono::DateTime;
use rusqlite::Connection;
use serde_json::Value;
use unicode_normalization::char::is_combining_mark;
use unicode_segmentation::UnicodeSegmentation;

const NAME_LIMIT: usize = 80;

/// All orchestration writers, including non-RPC forks, use the live server setting.
pub(crate) fn enabled(bus: &EventBus) -> bool {
    bus.setup_context()
        .is_some_and(|(_, settings)| settings["threadGroupsEnabled"] == true)
}

#[derive(Debug, serde::Serialize)]
pub struct ThreadGroup {
    id: String,
    name: String,
}

impl ThreadGroup {
    pub fn decode(value: &Value) -> Option<Self> {
        let id = trimmed_nonempty(&value["id"])?;
        let name = trimmed_nonempty(&value["name"])?;
        if id.len() > 64
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            || name.encode_utf16().count() > NAME_LIMIT
            || name.chars().any(char::is_control)
        {
            return None;
        }
        Some(Self { id, name })
    }

    pub(crate) fn new_for(thread: &Value) -> Option<Self> {
        let lineage = &thread["lineage"];
        if lineage["relationshipToParent"] == "subagent"
            || lineage["sideChat"] == true
            || lineage["workflowStep"] == true
            || !thread["delegatedFrom"].is_null()
            || !thread["workflowRun"].is_null()
        {
            return None;
        }
        Some(Self {
            id: uuid::Uuid::new_v4().to_string(),
            name: group_name(thread["title"].as_str().unwrap_or_default()),
        })
    }
}

pub(crate) fn same(group: Option<&ThreadGroup>, stored: &Value) -> bool {
    match group {
        None => stored.is_null(),
        Some(group) => stored["id"] == group.id && stored["name"] == group.name,
    }
}

fn group_name(title: &str) -> String {
    let line = title
        .split(|c: char| c.is_control() || c.is_whitespace() || c == '\u{feff}')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut kept = Vec::new();
    let mut length = 0;
    for segment in line.graphemes(true) {
        length += segment.encode_utf16().count();
        if length > NAME_LIMIT {
            // Some dependent vowels (notably Myanmar ါ) start a separate grapheme.
            let mut next = Some(segment);
            while next
                .and_then(|s| s.chars().next())
                .is_some_and(is_combining_mark)
            {
                next = kept.pop();
            }
            break;
        }
        kept.push(segment);
    }
    let name = kept.concat();
    match name.trim_end() {
        "" => "Thread group".to_owned(),
        name => name.to_owned(),
    }
}

fn millis(time: &Value) -> Option<i64> {
    DateTime::parse_from_rfc3339(time.as_str()?)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// Existing sleepers can dismiss older input waits and errors by snoozing. A new
/// member must not be hidden by an inherited snooze if it needs attention at all.
fn needs_attention(shell: &Value, snoozed_at: Option<i64>) -> bool {
    let newer = |time: &Value| snoozed_at.is_none_or(|at| millis(time).is_some_and(|t| t > at));
    let request = &shell["pendingRuntimeRequest"];
    (!request.is_null() && (request["kind"] != "user_input" || newer(&request["createdAt"])))
        || (shell["status"] == "failed" && newer(&shell["latestRunCompletedAt"]))
        || shell["pendingGuestMessageCount"].as_u64().unwrap_or(0) > 0
        || shell["guestShare"]["messages"]
            .as_array()
            .is_some_and(|messages| messages.iter().any(|m| m["status"] == "pending"))
        || shell["pendingBackgroundTasks"]
            .as_array()
            .is_some_and(|tasks| {
                tasks.iter().any(|task| {
                    task["needsUserAction"] == true
                        && (task["needsUserActionAt"].is_null()
                            || newer(&task["needsUserActionAt"]))
                })
            })
}

/// Read only the destination group's active, unsettled members, in the same
/// transaction as the edit. Do not re-snooze a rename or a currently sleeping thread.
pub(crate) fn join_snooze_until(
    db: &Connection,
    thread: &Value,
    group: &ThreadGroup,
    now: &str,
) -> rusqlite::Result<Option<String>> {
    let Ok(now) = DateTime::parse_from_rfc3339(now) else {
        return Ok(None);
    };
    if thread["group"]["id"] == group.id
        || !thread["archivedAt"].is_null()
        || !thread["pinnedAt"].is_null()
        || thread["settledOverride"] == "settled"
        || !thread["settledAt"].is_null()
        || millis(&thread["snoozedUntil"]).is_some_and(|t| t > now.timestamp_millis())
    {
        return Ok(None);
    }
    let mut members = db.prepare(
        "SELECT payload_json FROM orchestration_v2_projection_threads
         WHERE deleted_at IS NULL AND archived_at IS NULL
           AND json_extract(payload_json, '$.group.id') = ?1
           AND json_extract(payload_json, '$.settledAt') IS NULL
           AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'",
    )?;
    let mut latest: Option<(i64, String)> = None;
    for raw in members.query_map([&group.id], |r| r.get::<_, String>(0))? {
        let mut member: Value =
            serde_json::from_str(&raw?).map_err(|_| rusqlite::Error::InvalidQuery)?;
        let Some(until) = millis(&member["snoozedUntil"]).filter(|&t| t > now.timestamp_millis())
        else {
            return Ok(None);
        };
        crate::event_bus::enrich_shell(db, &mut member)?;
        if needs_attention(&member, millis(&member["snoozedAt"])) {
            return Ok(None);
        }
        if latest.as_ref().is_none_or(|(t, _)| until > *t) {
            latest = Some((until, member["snoozedUntil"].as_str().unwrap().to_owned()));
        }
    }
    let Some((_, until)) = latest else {
        return Ok(None);
    };
    let mut shell = thread.clone();
    crate::event_bus::enrich_shell(db, &mut shell)?;
    Ok((!needs_attention(&shell, None)).then_some(until))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn group_names_are_single_line_and_cut_between_whole_graphemes() {
        assert_eq!(group_name(" \n  One\t\u{007f}two \n"), "One two");
        assert_eq!(group_name("\u{0000}"), "Thread group");
        let prefix = "a".repeat(79);
        for suffix in ["ပါ", "e\u{0301}", "🇨🇦", "👩‍🚀"] {
            assert_eq!(group_name(&format!("{prefix}{suffix}")), prefix);
        }
    }

    #[test]
    fn group_creation_skips_unlisted_sources() {
        for source in [
            json!({"lineage":{"sideChat":true}}),
            json!({"lineage":{"relationshipToParent":"subagent"}}),
            json!({"lineage":{"workflowStep":true}}),
            json!({"workflowRun":{}}),
            json!({"delegatedFrom":{}}),
        ] {
            assert!(ThreadGroup::new_for(&source).is_none());
        }
    }
}
