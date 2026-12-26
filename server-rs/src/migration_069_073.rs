//! Migrations 069–073: message search, peer links and projection lookup indexes.
use rusqlite::Transaction;

const PLACEHOLDER: &str = "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]";
const SPACE: &str = "\t\n\x0b\x0c\r \u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

pub fn apply_migration_069_073(tx: &Transaction<'_>, id: i64) -> rusqlite::Result<()> {
    match id {
        69 => create_message_search(tx),
        70 => tx.execute_batch(include_str!("../migrations/070.sql")),
        71 => {
            let fenced: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('peer_environment_links') WHERE name='fenced')", [], |row| row.get(0))?;
            if !fenced {
                tx.execute_batch("ALTER TABLE peer_environment_links ADD COLUMN fenced INTEGER NOT NULL DEFAULT 0")?;
            }
            Ok(())
        }
        72 => tx.execute_batch(include_str!("../migrations/072.sql")),
        73 => tx.execute_batch(include_str!("../migrations/073.sql")),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}

// Invalid legacy thread JSON need not hide an otherwise searchable message.
pub(crate) fn excluded_thread_sql(row: &str) -> String {
    format!(
        "{row}.deleted_at IS NOT NULL OR {row}.archived_at IS NOT NULL
         OR CASE WHEN json_valid({row}.payload_json) THEN
              json_extract({row}.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
           OR json_extract({row}.payload_json, '$.lineage.sideChat') IS 1
           OR json_extract({row}.payload_json, '$.lineage.workflowStep') IS 1
           OR json_type({row}.payload_json, '$.delegatedFrom') IS 'object'
           OR json_extract({row}.payload_json, '$.handoff.state') IS 'departed'
         ELSE 0 END"
    )
}

/// Used by search triggers, historical backfills and post-VACUUM rebuilds.
pub(crate) fn indexed_message_condition(row: &str) -> String {
    let excluded = excluded_thread_sql("excluded_threads");
    format!(
        "{row}.streaming = 0 AND json_valid({row}.payload_json)
         AND ({row}.role = 'assistant' OR ({row}.role = 'user'
           AND COALESCE(json_extract({row}.payload_json, '$.createdBy'), 'user') = 'user'))
         AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_threads AS excluded_threads
           WHERE excluded_threads.thread_id = {row}.thread_id AND ({excluded}))
         AND CASE
           WHEN NOT json_valid({row}.payload_json) THEN NULL
           WHEN substr(json_extract({row}.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
             THEN ltrim(substr(json_extract({row}.payload_json, '$.text'), 12), '{SPACE}')
           ELSE json_extract({row}.payload_json, '$.text')
         END COLLATE BINARY <> '{PLACEHOLDER}'"
    )
}

fn folded(expr: &str) -> String {
    format!("replace(replace({expr}, '’', ''''), '‘', '''')")
}
pub(crate) fn text(row: &str, search_text: bool) -> String {
    let payload = format!("json_extract({row}.payload_json, '$.text')");
    if search_text {
        folded(&format!("COALESCE({row}.search_text, {payload})"))
    } else {
        folded(&payload)
    }
}

fn has_message_search(tx: &Transaction<'_>) -> rusqlite::Result<bool> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='orchestration_v2_message_search')",
        [],
        |row| row.get(0),
    )
}

// Migrations 69 and 74 precede the search_text column introduced at 81.
fn has_search_text(tx: &Transaction<'_>) -> rusqlite::Result<bool> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('orchestration_v2_projection_messages')
         WHERE name='search_text')",
        [],
        |row| row.get(0),
    )
}

pub(crate) fn recreate_message_search_triggers(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    if has_message_search(tx)? {
        create_message_search_triggers(tx)?;
    }
    Ok(())
}

fn create_message_search_triggers(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let search_text = has_search_text(tx)?;
    let new_text = text("new", search_text);
    let old_text = text("old", search_text);
    let condition = indexed_message_condition("new");
    let message_text = text("messages", search_text);
    let message_condition = indexed_message_condition("messages");
    let old_excluded = excluded_thread_sql("old");
    let new_excluded = excluded_thread_sql("new");
    let remove_thread = "DELETE FROM orchestration_v2_message_search WHERE rowid IN (
        SELECT messages.rowid FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id AND messages.streaming = 0
    );";
    tx.execute_batch(&format!(r#"
      DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert;
      DROP TRIGGER IF EXISTS orchestration_v2_message_search_update;
      DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete;
      DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_exclude;
      DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_include;

      CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages WHEN {condition}
      BEGIN INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, {new_text} WHERE json_extract(new.payload_json, '$.text') IS NOT NULL; END;
      CREATE TRIGGER orchestration_v2_message_search_update
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.streaming = 0 OR new.streaming = 0)
        AND (old.streaming IS NOT new.streaming OR old.role IS NOT new.role
          OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
          OR {old_text} IS NOT {new_text}
          OR json_extract(old.payload_json, '$.createdBy') IS NOT json_extract(new.payload_json, '$.createdBy'))
      BEGIN DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid AND old.streaming = 0;
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, {new_text} WHERE {condition}
          AND json_extract(new.payload_json, '$.text') IS NOT NULL; END;
      CREATE TRIGGER orchestration_v2_message_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages WHEN old.streaming = 0
      BEGIN DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid; END;

      CREATE TRIGGER orchestration_v2_message_search_thread_exclude
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN NOT ({old_excluded}) AND ({new_excluded})
      BEGIN {remove_thread} END;
      CREATE TRIGGER orchestration_v2_message_search_thread_include
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN ({old_excluded}) AND NOT ({new_excluded})
      BEGIN
        {remove_thread}
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, {message_text}
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id AND {message_condition}
          AND json_extract(messages.payload_json, '$.text') IS NOT NULL;
      END;
    "#))
}

/// Clearing and all refill pages share the caller's transaction. A missing index
/// means migration 69 selected scan-based search on this SQLite build.
pub(crate) fn rebuild_message_search(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    if !has_message_search(tx)? {
        return Ok(());
    }
    tx.execute_batch(
        "INSERT INTO orchestration_v2_message_search (orchestration_v2_message_search)
         VALUES ('delete-all')",
    )?;
    fill_message_search(tx)
}

fn fill_message_search(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    // Page over the source table, not the FTS rows: most messages in a range
    // may be ineligible, and VACUUM can have changed all the old rowids.
    let mut page = tx.prepare(
        "SELECT max(rowid) FROM (SELECT rowid FROM orchestration_v2_projection_messages
         WHERE rowid >= ?1 ORDER BY rowid LIMIT 500)",
    )?;
    let mut insert = tx.prepare(&format!(
        "INSERT INTO orchestration_v2_message_search (rowid, text)
         SELECT messages.rowid, {} FROM orchestration_v2_projection_messages AS messages
         WHERE messages.rowid BETWEEN ?1 AND ?2 AND {}
           AND json_extract(messages.payload_json, '$.text') IS NOT NULL",
        text("messages", has_search_text(tx)?),
        indexed_message_condition("messages")
    ))?;
    let mut start = i64::MIN;
    while let Some(end) = page.query_row([start], |row| row.get::<_, Option<i64>>(0))? {
        insert.execute([start, end])?;
        let Some(next) = end.checked_add(1) else {
            break;
        };
        start = next;
    }
    Ok(())
}

fn create_message_search(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    let create = tx.execute_batch("CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, content = '', contentless_delete = 1, tokenize = 'trigram remove_diacritics 1')");
    match create {
        Ok(()) => (),
        Err(rusqlite::Error::SqliteFailure(error, message)) if error.extended_code == 1 => {
            eprintln!(
                "Message search index unavailable; search will scan messages: {}",
                message.unwrap_or_default()
            );
            return Ok(());
        }
        Err(error) => return Err(error),
    }
    create_message_search_triggers(tx)?;
    fill_message_search(tx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migrations::run_ported_migrations_to;
    use rusqlite::{params, Connection};

    #[test]
    fn source_schema_and_search_triggers_match_historical_migrations() {
        let mut db = Connection::open_in_memory().unwrap();
        run_ported_migrations_to(&mut db, 68).unwrap();
        let insert="INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json) VALUES (?1,'t',?2,?3,'x','x',?4)";
        for (id, role, streaming, payload) in [
            ("user", "user", 0, r#"{"text":"needle from user"}"#),
            (
                "assistant",
                "assistant",
                0,
                r#"{"text":"needle from assistant"}"#,
            ),
            (
                "streaming",
                "assistant",
                1,
                r#"{"text":"needle streaming"}"#,
            ),
            (
                "notice",
                "user",
                0,
                r#"{"text":"needle notice","createdBy":"agent"}"#,
            ),
        ] {
            db.execute(insert, params![id, role, streaming, payload])
                .unwrap();
        }
        let tx = db.transaction().unwrap();
        for id in 69..=73 {
            apply_migration_069_073(&tx, id).unwrap();
        }
        // Migration 071 is intentionally safe for preview databases that already have the column.
        apply_migration_069_073(&tx, 71).unwrap();
        let available: bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='orchestration_v2_message_search')",[],|r|r.get(0)).unwrap();
        if !available {
            // SQLite builds without the configured tokenizer select the scan path.
            // Exercise the same trigger and predicate SQL with its supported trigram tokenizer.
            tx.execute_batch("CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, content='', contentless_delete=1, tokenize='trigram')").unwrap();
            create_message_search_triggers(&tx).unwrap();
            tx.execute_batch(&format!("INSERT INTO orchestration_v2_message_search(rowid,text) SELECT messages.rowid, {} FROM orchestration_v2_projection_messages AS messages WHERE {} AND json_extract(messages.payload_json,'$.text') IS NOT NULL",text("messages",false),indexed_message_condition("messages"))).unwrap();
        }
        tx.commit().unwrap();
        let search = || -> Vec<String> {
            db.prepare("SELECT m.message_id FROM orchestration_v2_message_search s JOIN orchestration_v2_projection_messages m ON m.rowid=s.rowid WHERE orchestration_v2_message_search MATCH 'needle' ORDER BY m.message_id").unwrap().query_map([],|r|r.get(0)).unwrap().collect::<Result<_,_>>().unwrap()
        };
        assert_eq!(search(), vec!["assistant", "user"]);
        db.execute(
            "DELETE FROM orchestration_v2_projection_messages WHERE message_id='user'",
            [],
        )
        .unwrap();
        assert_eq!(search(), vec!["assistant"]);
        let placeholder=serde_json::json!({"text":format!("uLtRaThInK:\n\u{a0}{PLACEHOLDER}"),"createdBy":"user"}).to_string();
        db.execute(insert, params!["placeholder", "user", 0, placeholder])
            .unwrap();
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM orchestration_v2_message_search",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(db.query_row("SELECT count(*) FROM pragma_table_info('peer_environment_links') WHERE name='fenced' AND dflt_value='0'",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        for index in [
            "orchestration_v2_projection_turn_items_waiting_link_idx",
            "orchestration_v2_projection_turn_items_active_ordinal_idx",
            "orchestration_v2_projection_turn_items_active_run_idx",
        ] {
            assert_eq!(
                db.query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE name=?1",
                    [index],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
                1
            );
        }
    }
}
