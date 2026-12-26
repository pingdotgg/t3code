//! Migrations 120–135: peer and feedback repairs, workflow and scheduling schema,
//! search maintenance and historical dynamic tool output cleanup.
use crate::message_search_text::readable_search_text;
use crate::migration_069_073::{rebuild_message_search, recreate_message_search_triggers};
use crate::tool_output_image_bytes::strip_unserved_tool_output_image_bytes;
use rusqlite::{params, types::FromSql, ToSql, Transaction};

pub fn apply_migration_120_135(tx: &Transaction<'_>, id: i64) -> rusqlite::Result<()> {
    match id {
        // Reachability is checked live now. Keep errors returned by the peer itself.
        120 => tx.execute_batch(
            "UPDATE peer_environment_links SET last_error = NULL
             WHERE last_error LIKE '% did not answer%'
                OR last_error LIKE 'Transport error (%'
                OR last_error LIKE 'Transport: %'
                OR last_error LIKE 'Operation timed out after %';",
        ),
        121 => tx.execute_batch(
            "ALTER TABLE agent_feedback ADD COLUMN error_code TEXT;
             CREATE INDEX agent_feedback_problem_idx ON agent_feedback(subject, created_at);",
        ),
        122 => tx.execute_batch(
            "CREATE TABLE workflow_opened_run_receipts (
               workflow TEXT NOT NULL,
               idempotency_key TEXT NOT NULL,
               PRIMARY KEY (workflow, idempotency_key)
             ) WITHOUT ROWID;",
        ),
        123 => tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS workflow_runs_status_tags
             ON workflow_runs (status, started_at, tags_json);",
        ),
        124 => tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pull_requests_idx
             ON orchestration_v2_projection_threads(updated_at, thread_id, archived_at)
             WHERE deleted_at IS NULL
               AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL;",
        ),
        125 => tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS workflow_run_references_key ON workflow_run_references (key);
             CREATE INDEX IF NOT EXISTS workflow_run_references_url ON workflow_run_references (url)
             WHERE url IS NOT NULL;",
        ),
        126 => tx.execute_batch(
            "ALTER TABLE scheduled_tasks ADD COLUMN pending_outcome_thread_id TEXT;
             ALTER TABLE scheduled_tasks ADD COLUMN pending_outcome_message_id TEXT;",
        ),
        127 => tx.execute_batch(
            "CREATE INDEX orchestration_v2_projection_runs_scheduled_prompt_idx
             ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.userMessageId'), ordinal)
             WHERE json_valid(payload_json)
               AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*';",
        ),
        128 => tx.execute_batch(
            "CREATE INDEX orchestration_v2_projection_runs_restart_continuation_idx
             ON orchestration_v2_projection_runs(
               thread_id, json_extract(payload_json, '$.restartContinuationOfRunId'), ordinal
             )
             WHERE json_valid(payload_json)
               AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL;",
        ),
        129 => tx.execute_batch(
            "CREATE TABLE pending_settle_scripts (
               thread_id TEXT PRIMARY KEY,
               settled_at TEXT NOT NULL
             );",
        ),
        130 => {
            recreate_message_search_triggers(tx)?;
            rebuild_message_search(tx)
        }
        131 => tx.execute_batch(
            "CREATE TABLE workflow_run_result_previews (
               run_id TEXT PRIMARY KEY NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
               preview_json TEXT NOT NULL
             ) WITHOUT ROWID;",
        ),
        132 => tx.execute_batch("DROP INDEX IF EXISTS idx_orch_command_receipts_sequence;"),
        133 => strip_stored_tool_images(tx),
        134 => refresh_link_labels(tx),
        135 => tx.execute_batch("ALTER TABLE scheduled_tasks ADD COLUMN gate_script TEXT;"),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}

// Finish each keyset read before writing the same table. A single old tool result can
// hold many MB, so pages contain only keys, never batches of JSON payloads.
fn visit_keys<K: FromSql + ToSql>(
    tx: &Transaction<'_>,
    sql: &str,
    mut after: K,
    mut visit: impl FnMut(&K) -> rusqlite::Result<()>,
) -> rusqlite::Result<()> {
    let mut select = tx.prepare(sql)?;
    loop {
        let keys = select
            .query_map([&after], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<K>>>()?;
        if keys.is_empty() {
            return Ok(());
        }
        for key in keys {
            visit(&key)?;
            after = key;
        }
    }
}

fn strip_stored_tool_images(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    // Also repair the event source, or replay would restore the removed bytes.
    for (table, key, filter) in [
        ("orchestration_v2_projection_turn_items", "rowid", "type = 'dynamic_tool'"),
        ("orchestration_events", "sequence", "application_event_version = 2
          AND aggregate_kind = 'thread' AND event_type = 'turn-item.updated'
          AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.type') END = 'dynamic_tool'"),
    ] {
        let keys = format!(
            "SELECT {key} FROM {table}
             WHERE {key} > ?1 AND instr(payload_json, 'image') > 0
               AND json_valid(payload_json) AND {filter}
             ORDER BY {key} LIMIT 200"
        );
        let mut read = tx.prepare(&format!("SELECT payload_json FROM {table} WHERE {key} = ?1"))?;
        let mut write = tx.prepare(&format!("UPDATE {table} SET payload_json = ?2 WHERE {key} = ?1"))?;
        visit_keys(tx, &keys, 0_i64, |id| {
            let mut item = read.query_row([id], |row| {
                let raw = row.get::<_, String>(0)?;
                serde_json::from_str(&raw).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(error))
                })
            })?;
            if strip_unserved_tool_output_image_bytes(&mut item) {
                write.execute(params![id, item.to_string()])?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

fn refresh_link_labels(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let mut read = tx.prepare(
        "SELECT json_extract(payload_json, '$.text') FROM orchestration_v2_projection_messages
         WHERE message_id = ?1",
    )?;
    // IS NOT handles both transitions to and from NULL. The update trigger refreshes FTS.
    let mut write = tx.prepare(
        "UPDATE orchestration_v2_projection_messages SET search_text = ?2
         WHERE message_id = ?1 AND search_text IS NOT ?2",
    )?;
    visit_keys(
        tx,
        "SELECT message_id FROM orchestration_v2_projection_messages
         WHERE message_id > ?1 AND streaming = 0 AND payload_json LIKE '%](%'
           AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.text') END = 'text'
         ORDER BY message_id LIMIT 500",
        String::new(),
        |id| {
            let text: String = read.query_row([id], |row| row.get(0))?;
            write.execute(params![id, readable_search_text(&text)])?;
            Ok(())
        },
    )
}

#[cfg(test)]
mod tests;
