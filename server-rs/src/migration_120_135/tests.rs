use crate::message_search_text::{plain_search_text, readable_search_text};
use crate::migration_history::{has_pending, MANIFEST};
use crate::migrations::{run_ported_migrations, run_ported_migrations_to, MigrationError};
use crate::tool_output_image_bytes::strip_unserved_tool_output_image_bytes;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

fn through(id: i64) -> Connection {
    let mut db = Connection::open_in_memory().unwrap();
    run_ported_migrations_to(&mut db, id).unwrap();
    db
}

fn count(db: &Connection, sql: &str) -> i64 {
    db.query_row(sql, [], |row| row.get(0)).unwrap()
}

#[test]
fn upgrade_from_119_repairs_peer_errors_and_installs_schema_once() {
    let mut db = through(119);
    db.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    for (id, error) in [
        ("unreachable", "My peer did not answer in time"),
        ("transport", "Transport error (unavailable)"),
        ("failed", "Transport: unavailable"),
        ("timeout", "Operation timed out after 20s"),
        ("refused", "Request refused by peer"),
    ] {
        db.execute(
            "INSERT INTO peer_environment_links(environment_id,secret_name,label,urls_json,access,linked_at,expires_at,last_error)
             VALUES (?1,'fixture',?1,'[]','read','x','y',?2)",
            [id, error],
        ).unwrap();
    }
    let before: Vec<_> = MANIFEST[..119]
        .iter()
        .map(|&(id, name)| (id, name.to_owned()))
        .collect();
    assert!(has_pending(&before));
    let report = run_ported_migrations(&mut db).unwrap();
    assert!(report.warnings.is_empty());
    assert_eq!(
        report.applied.iter().map(|r| r.0).collect::<Vec<_>>(),
        (120..=135).collect::<Vec<_>>()
    );
    assert_eq!(report.applied[10].1, "CleanMessageSearchIndex");
    assert_eq!(report.applied[13].1, "StripStoredToolOutputImageBytes");
    assert_eq!(report.applied[14].1, "RefreshLinkLabelSearchText");
    assert!(!has_pending(&report.applied));
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM peer_environment_links WHERE last_error IS NULL"
        ),
        4
    );
    assert_eq!(count(&db, "SELECT count(*) FROM peer_environment_links WHERE last_error='Request refused by peer'"), 1);
    for (table, column) in [
        ("agent_feedback", "error_code"),
        ("scheduled_tasks", "pending_outcome_thread_id"),
        ("scheduled_tasks", "pending_outcome_message_id"),
        ("scheduled_tasks", "gate_script"),
    ] {
        let valid: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2 AND type='TEXT' AND [notnull]=0)",
            [table, column], |r| r.get(0),
        ).unwrap();
        assert!(valid, "{table}.{column}");
    }
    for name in [
        "agent_feedback_problem_idx",
        "workflow_runs_status_tags",
        "workflow_run_references_key",
        "workflow_run_references_url",
        "orchestration_v2_projection_threads_pull_requests_idx",
        "orchestration_v2_projection_runs_scheduled_prompt_idx",
        "orchestration_v2_projection_runs_restart_continuation_idx",
    ] {
        assert!(
            db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?1 AND type='index'")
                .unwrap()
                .exists([name])
                .unwrap(),
            "{name}"
        );
    }
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM sqlite_schema WHERE name='idx_orch_command_receipts_sequence'"
        ),
        0
    );
    db.execute_batch(
        "INSERT INTO workflow_opened_run_receipts VALUES ('w','once'),('other','once');
         INSERT INTO pending_settle_scripts VALUES ('t','now');
         INSERT INTO workflow_runs(run_id,workflow,version,engine_tag,idempotency_key,title,status,started_at,updated_at)
         VALUES ('r','w',1,'engine','once','test','done','x','x');
         INSERT INTO workflow_run_result_previews VALUES ('r','{}');
         DELETE FROM workflow_runs WHERE run_id='r';
         UPDATE peer_environment_links SET last_error = 'Transport: new' WHERE environment_id='failed';",
    ).unwrap();
    assert!(db
        .execute(
            "INSERT INTO workflow_opened_run_receipts VALUES ('w','once')",
            []
        )
        .is_err());
    assert_eq!(
        count(&db, "SELECT count(*) FROM workflow_run_result_previews"),
        0
    );
    assert!(run_ported_migrations(&mut db).unwrap().applied.is_empty());
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM peer_environment_links WHERE last_error='Transport: new'"
        ),
        1
    );
    assert!(run_ported_migrations_to(&mut db, 136).is_err());
    db.execute(
        "DELETE FROM effect_sql_migrations WHERE migration_id=133",
        [],
    )
    .unwrap();
    assert!(matches!(
        run_ported_migrations(&mut db),
        Err(MigrationError::SkippedV2(_))
    ));
}

// Exercise triggers with the basic trigram tokenizer too if the bundled SQLite
// lacks the remove_diacritics option and selected scan-only search at 69.
fn with_search() -> Connection {
    let db = through(129);
    db.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS orchestration_v2_message_search
         USING fts5(text, content='', contentless_delete=1, tokenize='trigram');",
    )
    .unwrap();
    db
}

const MESSAGE: &str = "INSERT INTO orchestration_v2_projection_messages
    (message_id,thread_id,role,streaming,created_at,updated_at,payload_json,search_text)
    VALUES (?1,?2,'assistant',?3,'now','now',?4,?5)";

fn indexed(db: &Connection, phrase: &str) -> i64 {
    db.query_row(
        "SELECT count(*) FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH ?1",
        [format!("\"{phrase}\"")], |r| r.get(0),
    ).unwrap()
}

#[test]
fn cleans_stale_fts_rows_and_tracks_thread_visibility_and_message_changes() {
    let mut db = with_search();
    db.execute_batch(
        "DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert;
         DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_exclude;
         DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_include;
         INSERT INTO orchestration_v2_message_search(rowid,text) VALUES(98765,'stale');",
    )
    .unwrap();
    for (thread, payload) in [
        ("regular", "{}"),
        ("damaged", "not-json"),
        (
            "agent",
            r#"{"lineage":{"relationshipToParent":"subagent"}}"#,
        ),
        ("side", r#"{"lineage":{"sideChat":true}}"#),
        ("workflow", r#"{"lineage":{"workflowStep":true}}"#),
        ("remote", r#"{"delegatedFrom":{}}"#),
        ("departed", r#"{"handoff":{"state":"departed"}}"#),
    ] {
        db.execute(
            "INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
             VALUES (?1,'p','Title','codex','full-access','default','now','now',?2)", [thread, payload],
        ).unwrap();
        db.execute(
            MESSAGE,
            params![
                thread,
                thread,
                0,
                r#"{"text":"needle"}"#,
                Option::<String>::None
            ],
        )
        .unwrap();
    }
    db.execute(
        MESSAGE,
        params!["bad", "regular", 0, "bad json", None::<String>],
    )
    .unwrap();
    db.execute(
        MESSAGE,
        params![
            "stream",
            "regular",
            1,
            r#"{"text":"needle"}"#,
            None::<String>
        ],
    )
    .unwrap();
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<501)
         INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,role,streaming,created_at,updated_at,payload_json,search_text)
         SELECT 'row-'||i,'regular','user',0,'x','x','{\"text\":\"source\"}','it’s visible' FROM n;",
    ).unwrap();
    run_ported_migrations_to(&mut db, 130).unwrap();
    assert_eq!(indexed(&db, "stale"), 0);
    assert_eq!(indexed(&db, "needle"), 2);
    assert_eq!(indexed(&db, "it's visible"), 501);
    assert_eq!(indexed(&db, "source"), 0);
    for (exclude, include) in [
        ("archived_at='x'", "archived_at=NULL"),
        ("deleted_at='x'", "deleted_at=NULL"),
        (
            "payload_json='{\"handoff\":{\"state\":\"departed\"}}'",
            "payload_json='{}'",
        ),
    ] {
        for (change, expected) in [(exclude, 0), (include, 501)] {
            db.execute(&format!("UPDATE orchestration_v2_projection_threads SET {change} WHERE thread_id='regular'"), []).unwrap();
            assert_eq!(indexed(&db, "visible"), expected);
        }
    }
    db.execute_batch(
        "UPDATE orchestration_v2_projection_messages SET streaming=0 WHERE message_id='stream';
         UPDATE orchestration_v2_projection_messages SET payload_json='{\"text\":\"needle\"}' WHERE message_id='bad';
         UPDATE orchestration_v2_projection_messages SET payload_json='not-json' WHERE message_id='regular';",
    ).unwrap();
    assert_eq!(indexed(&db, "needle"), 3);
    db.execute(
        MESSAGE,
        params!["new", "regular", 0, r#"{"text":"needle"}"#, None::<String>],
    )
    .unwrap();
    assert_eq!(indexed(&db, "needle"), 4);
    db.execute(
        "DELETE FROM orchestration_v2_projection_messages WHERE message_id='new'",
        [],
    )
    .unwrap();
    assert_eq!(indexed(&db, "needle"), 3);
}

#[test]
fn scan_only_database_keeps_working_and_refreshes_search_text() {
    let mut db = through(129);
    db.execute_batch(
        "DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert;
         DROP TRIGGER IF EXISTS orchestration_v2_message_search_update;
         DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete;
         DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_exclude;
         DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_include;
         DROP TABLE IF EXISTS orchestration_v2_message_search;",
    )
    .unwrap();
    db.execute(
        MESSAGE,
        params![
            "link",
            "t",
            0,
            json!({"text":r"[version\#1](file)"}).to_string(),
            None::<String>
        ],
    )
    .unwrap();
    run_ported_migrations(&mut db).unwrap();
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM sqlite_schema WHERE name LIKE 'orchestration_v2_message_search%'"
        ),
        0
    );
    assert_eq!(count(&db, "SELECT count(*) FROM orchestration_v2_projection_messages WHERE search_text='version#1'"), 1);
}

#[test]
fn refreshes_escaped_link_labels_across_pages_without_touching_streams_or_plain_text() {
    let mut db = with_search();
    run_ported_migrations_to(&mut db, 133).unwrap();
    let text =
        json!({"text":r"Updated [posts.\$postId\_x.tsx](<src/routes/My File.tsx>)"}).to_string();
    for i in (0..502).rev() {
        let old = (i % 2 == 0).then_some(r"Updated posts.\$postId_x.tsx");
        db.execute(MESSAGE, params![format!("m-{i:03}"), "t", 0, text, old])
            .unwrap();
    }
    db.execute(MESSAGE, params!["stream", "t", 1, text, "old"])
        .unwrap();
    db.execute(
        MESSAGE,
        params!["plain", "t", 0, r#"{"text":"See [notes](url)"}"#, "stale"],
    )
    .unwrap();
    db.execute(MESSAGE, params!["bad", "t", 0, "{](bad", "old"])
        .unwrap();
    assert_eq!(indexed(&db, "posts.$postId_x.tsx"), 0);
    run_ported_migrations_to(&mut db, 134).unwrap();
    assert_eq!(indexed(&db, "posts.$postId_x.tsx"), 502);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM orchestration_v2_projection_messages WHERE search_text='old'"
        ),
        2
    );
    assert_eq!(count(&db, "SELECT count(*) FROM orchestration_v2_projection_messages WHERE message_id='plain' AND search_text IS NULL"), 1);
}

#[test]
fn link_parser_respects_code_images_balanced_destinations_and_single_pass_escapes() {
    for (raw, expected) in [
        (
            r#"See [v1\.2 \#3](https://x/a_(b_(c)) "say \"v2\"")"#,
            "See v1.2 #3",
        ),
        (
            r"Open [![\_badge\_](badge.png)](https://example) now",
            "Open _badge_ now",
        ),
        (
            r"[\[fix\](retention)](url) [&#91;name&#93;](a) [\&#91;lit\&#93;](b)",
            "[fix](retention) [name] &#91;lit&#93;",
        ),
        (
            r"[\_caption\_ `[a](literal)`](url) and \[esc](url)",
            r"_caption_ `[a](literal)` and \[esc](url)",
        ),
        (r"[é [a] \$1](<local file> 'title')", "é [a] $1"),
        (r"[\_a](a\)b) [b](<> (alt))", "_a b"),
    ] {
        assert_eq!(
            readable_search_text(raw).as_deref(),
            Some(expected),
            "{raw}"
        );
        assert_eq!(plain_search_text(raw), expected);
    }
    assert_eq!(plain_search_text("[label](url)"), "label");
    assert_eq!(readable_search_text("[label](url)"), None);
    for raw in [
        r"\[\_a](url)",
        "`[\\_a](url)`",
        "[\\_a](url\n)",
        r"[\_a](bad address)",
    ] {
        assert_eq!(plain_search_text(raw), raw);
        assert_eq!(readable_search_text(raw), None);
    }
    let citation = "[Assistant quote](t3-citation://v1/a/b/c?text=A+quote&start=0&end=7&prefix=&suffix=&comment=good)";
    assert_eq!(
        readable_search_text(&format!("{citation} [notes](url)")).as_deref(),
        Some("A quote\nComment: good notes")
    );
}

const ITEM: &str = "INSERT INTO orchestration_v2_projection_turn_items
    (turn_item_id,thread_id,ordinal,type,status,updated_at,payload_json)
    VALUES (?1,'t',1,?2,'completed','now',?3)";
const EVENT: &str = "INSERT INTO orchestration_events
    (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
    VALUES (?1,?2,?1,1,?3,'now','provider',?4,'{}',?5)";

#[test]
fn strips_unserved_bytes_in_projection_and_replay_across_pages_atomically() {
    let mut db = through(132);
    let data = "A".repeat(66) + "==";
    let raw = json!({"type":"dynamic_tool","input":{"image":{"data":data}},"output":{
        "file":{"type":"image/png","base64":data,"name":"keep"},
        "content":[{"type":"image","mimeType":"image/png","data":data}]
    }})
    .to_string();
    for i in (0..405).rev() {
        let id = format!("id-{i:03}");
        db.execute(ITEM, params![id, "dynamic_tool", raw]).unwrap();
        db.execute(EVENT, params![id, "thread", "turn-item.updated", raw, 2])
            .unwrap();
    }
    for (id, kind, event, version) in [
        ("legacy", "thread", "turn-item.updated", 1),
        ("project", "project", "turn-item.updated", 2),
        ("different", "thread", "node.updated", 2),
    ] {
        db.execute(EVENT, params![id, kind, event, raw, version])
            .unwrap();
    }
    db.execute(ITEM, params!["not-tool", "other", raw]).unwrap();
    db.execute(ITEM, params!["broken", "dynamic_tool", "bad image"])
        .unwrap();
    db.execute(
        EVENT,
        params!["broken", "thread", "turn-item.updated", "bad image", 2],
    )
    .unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_event BEFORE UPDATE ON orchestration_events WHEN old.event_id='id-001'
         BEGIN SELECT raise(ABORT, 'injected error'); END;",
    )
    .unwrap();
    assert!(run_ported_migrations(&mut db).is_err());
    assert_eq!(
        count(&db, "SELECT max(migration_id) FROM effect_sql_migrations"),
        132
    );
    assert_eq!(count(&db, "SELECT count(*) FROM orchestration_v2_projection_turn_items WHERE payload_json LIKE '%sizeBytes%'"), 0);
    db.execute_batch("DROP TRIGGER fail_event").unwrap();
    run_ported_migrations(&mut db).unwrap();
    for (table, untouched) in [
        ("orchestration_v2_projection_turn_items", 1),
        ("orchestration_events", 3),
    ] {
        let original: i64 = db
            .query_row(
                &format!("SELECT count(*) FROM {table} WHERE payload_json=?1"),
                [&raw],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(original, untouched);
        assert_eq!(
            count(
                &db,
                &format!("SELECT count(*) FROM {table} WHERE payload_json='bad image'")
            ),
            1
        );
        let repaired: i64 = db
            .query_row(
                &format!(
                    "SELECT count(*) FROM {table} WHERE json_valid(payload_json)
               AND json_extract(payload_json,'$.output.file.sizeBytes')=49
               AND json_type(payload_json,'$.output.file.base64') IS NULL
               AND json_extract(payload_json,'$.output.file.name')='keep'
               AND json_extract(payload_json,'$.output.content[0].data')=?1
               AND json_extract(payload_json,'$.input.image.data')=?1"
                ),
                [&data],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(repaired, 405);
    }
}

#[test]
fn preserves_served_blocks_and_non_image_data_but_not_duplicate_previews() {
    let data = "A".repeat(64);
    let image =
        json!({"type":"image", "source":{"type":"base64","media_type":"image/PNG","data":data}});
    let mut item = json!({"type":"dynamic_tool", "output":vec![image.clone();9]});
    assert!(strip_unserved_tool_output_image_bytes(&mut item));
    assert_eq!(item["output"][7], image);
    assert_eq!(item["output"][8]["source"]["sizeBytes"], 48);
    assert!(!strip_unserved_tool_output_image_bytes(&mut item));
    for path in [
        "/tmp/notes.txt",
        "https://example.test/file.png",
        "two\nlines.png",
    ] {
        let mut item =
            json!({"type":"dynamic_tool", "viewedImagePath":path,"output":{"content":[image]}});
        assert!(!strip_unserved_tool_output_image_bytes(&mut item));
        assert_eq!(item["output"]["content"][0], image);
    }
    let keep = json!([{"type":"image","data":"AA=="},{"mimeType":"application/pdf","data":data},
        {"type":"image","blob":format!("data:image/png;base64,{data}")},{"mimeType":"image/png","type":"file","data":data}]);
    let mut item: Value = json!({"type":"dynamic_tool", "viewedImagePath":" file:///tmp/shot.PNG ", "output":{
        "content":[image],"metadata":keep,"image":{"blob":data,"data":null}
    }});
    assert!(strip_unserved_tool_output_image_bytes(&mut item));
    assert_eq!(item["output"]["content"][0]["source"]["sizeBytes"], 48);
    assert_eq!(item["output"]["image"], json!({"data":null,"sizeBytes":48}));
    assert_eq!(item["output"]["metadata"], keep);
}
