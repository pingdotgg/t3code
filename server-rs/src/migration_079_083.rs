//! Migrations 079–083: recovery indexes and readable citation search text.
use crate::message_search_text::readable_search_text;
use crate::migration_069_073::recreate_message_search_triggers;
use rusqlite::{params, Transaction};

pub fn apply_migration_079_083(tx: &Transaction<'_>, id: i64) -> rusqlite::Result<()> {
    match id {
        79 => tx.execute_batch(include_str!("../migrations/079.sql")),
        80 => tx.execute_batch(include_str!("../migrations/080.sql")),
        81 => add_message_search_text(tx),
        82 => tx.execute_batch(include_str!("../migrations/082.sql")),
        83 => tx.execute_batch(include_str!("../migrations/083.sql")),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}
fn add_message_search_text(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE orchestration_v2_projection_messages ADD COLUMN search_text TEXT",
    )?;
    recreate_message_search_triggers(tx)?;
    let mut after = String::new();
    loop {
        let rows = {
            let mut stmt=tx.prepare("SELECT message_id, json_extract(payload_json,'$.text') FROM orchestration_v2_projection_messages WHERE message_id > ?1 AND payload_json LIKE '%t3-citation://%' AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json,'$.text') END='text' ORDER BY message_id LIMIT 500")?;
            let rows = stmt
                .query_map([&after], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for (id, text) in &rows {
            if let Some(readable) = readable_search_text(text) {
                tx.execute("UPDATE orchestration_v2_projection_messages SET search_text=?1 WHERE message_id=?2",params![readable,id])?;
            }
        }
        if rows.len() < 500 {
            break;
        }
        after = rows.last().expect("nonempty page").0.clone();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::message_search_text::assistant_citations_to_plain_text;
    use crate::migrations::run_ported_migrations_to;
    use rusqlite::Connection;
    use serde_json::json;

    const CITATION: &str="[Assistant quote](t3-citation://v1/environment%3Alocal/thread%3Aquoted/quoted-answer?text=A+lighthouse+guides+ships+safely+through+the+darkness.&start=0&end=54&prefix=beacon01&suffix=harbor&comment=what+are+you+talking+about)";
    const READABLE: &str="A lighthouse guides ships safely through the darkness.\nComment: what are you talking about";
    #[test]
    fn citation_backfill_and_index_updates_across_500_row_pages() {
        let mut db = Connection::open_in_memory().unwrap();
        run_ported_migrations_to(&mut db, 78).unwrap();
        let insert="INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json) VALUES (?1,'t','user',0,'x','x',?2)";
        for i in 0..501 {
            db.execute(
                insert,
                params![format!("page-{i:03}"), json!({"text":CITATION}).to_string()],
            )
            .unwrap();
        }
        db.execute(
            insert,
            params![
                "invalid",
                json!({"text":"[Assistant quote](t3-citation://v1/not-a-citation)"}).to_string()
            ],
        )
        .unwrap();
        db.execute(
            insert,
            params!["plain", json!({"text":"quiet silver lantern"}).to_string()],
        )
        .unwrap();
        db.execute(
            insert,
            params!["unreadable", json!({"text":20261001}).to_string()],
        )
        .unwrap();
        let tasks="INSERT INTO scheduled_tasks(task_id,title,prompt,enabled,schedule_json,project_id,thread_id,workspace_strategy_json,model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,created_at,updated_at,last_run_status,run_count) VALUES (?1,'t','p',1,'{}','p',?2,'{}','{}','full-access','default','user','web','x','x','never',0)";
        db.execute(tasks, params!["with-thread", Some("thread")])
            .unwrap();
        db.execute(tasks, params!["without-thread", Option::<String>::None])
            .unwrap();
        let tx = db.transaction().unwrap();
        for id in 79..=83 {
            apply_migration_079_083(&tx, id).unwrap();
        }
        tx.commit().unwrap();
        for id in ["page-000", "page-500"] {
            assert_eq!(db.query_row("SELECT search_text FROM orchestration_v2_projection_messages WHERE message_id=?1",[id],|r|r.get::<_,String>(0)).unwrap(),READABLE);
        }
        for id in ["invalid", "plain", "unreadable"] {
            assert!(db.query_row("SELECT search_text FROM orchestration_v2_projection_messages WHERE message_id=?1",[id],|r|r.get::<_,Option<String>>(0)).unwrap().is_none());
        }
        for (id, mode) in [
            ("with-thread", "continue"),
            ("without-thread", "new_thread"),
        ] {
            assert_eq!(
                db.query_row(
                    "SELECT thread_mode FROM scheduled_tasks WHERE task_id=?1",
                    [id],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
                mode
            );
        }
        for index in [
            "orchestration_v2_projection_threads_subagent_result_idx",
            "orchestration_v2_projection_runs_delegated_delivery_idx",
            "orchestration_v2_projection_turn_items_conversation_idx",
            "orchestration_v2_projection_nodes_settled_leaf_idx",
            "orchestration_v2_projection_context_transfers_source_thread_status_idx",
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
        assert_eq!(db.query_row("SELECT count(*) FROM sqlite_schema WHERE name='orchestration_v2_projection_context_transfers_source_thread_idx'",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        let available:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='orchestration_v2_message_search')",[],|r|r.get(0)).unwrap();
        if available {
            assert_eq!(db.query_row("SELECT count(*) FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH '\"what are you talking about\"'",[],|r|r.get::<_,i64>(0)).unwrap(),501);
            assert_eq!(db.query_row("SELECT count(*) FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'beacon01'",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        }
    }
    #[test]
    fn validates_citations_before_replacing_them() {
        assert_eq!(
            assistant_citations_to_plain_text(&format!("before {CITATION} after")),
            format!("before {READABLE} after")
        );
        let cases = [
            "t3-citation://v1/a/b/c?text=ok&start=0&end=1&prefix=&suffix=&extra=x",
            "t3-citation://v1/a/b/c?text=ok&start=2&end=1&prefix=&suffix=",
            "t3-citation://v1/a/%FF/c?text=ok&start=0&end=1&prefix=&suffix=",
            "t3-citation://v1/a/b/c?text=ok&start=0&end=1&prefix=&suffix=&comment=a&comment=b",
        ];
        for href in cases {
            let original = format!("[Assistant quote]({href})");
            assert_eq!(assistant_citations_to_plain_text(&original), original);
        }
        let nested = format!("[Assistant quote](t3-citation://v1/invalid {CITATION}");
        assert_eq!(
            assistant_citations_to_plain_text(&nested),
            format!("[Assistant quote](t3-citation://v1/invalid {READABLE}")
        );
    }
}
