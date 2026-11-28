//! Integration test spawning `conn-database-helper` over stdio against a temp SQLite database.
#![cfg(feature = "runner")]

use std::process::Command;

use conn_database::api::{
    CallOptions, describe_database_table, list_database_tables, run_read_only_query,
};
use conn_database::{DatabaseConnection, DatabaseDriver, DatabaseHelperClient};

#[tokio::test]
#[expect(
    clippy::panic_in_result_fn,
    reason = "integration test uses assertions and ? for setup"
)]
async fn helper_binary_executes_sqlite_queries_over_stdio() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("test.sqlite");
    let status = Command::new("sqlite3")
        .arg(&db_path)
        .arg(
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\
             INSERT INTO items (id, name) VALUES (1, 'alpha'), (2, 'beta');",
        )
        .status()?;
    assert!(status.success(), "sqlite3 created test database");

    let helper_bin = env!("CARGO_BIN_EXE_conn-database-helper");
    let client = DatabaseHelperClient::with_binary(helper_bin);
    let connection = DatabaseConnection {
        driver: DatabaseDriver::Sqlite,
        host: String::new(),
        port: None,
        database: db_path.to_string_lossy().into_owned(),
        username: String::new(),
        password: String::new(),
        vault_item_id: None,
        ssh: None,
    };

    let tables = list_database_tables(&client, &connection, CallOptions::default()).await?;
    assert_eq!(tables, vec!["items".to_owned()], "lists items table");

    let columns =
        describe_database_table(&client, &connection, "items", CallOptions::default()).await?;
    assert_eq!(columns.len(), 2, "describes id and name columns");
    assert!(columns[0].primary, "id is primary key");

    let result = run_read_only_query(
        &client,
        &connection,
        "SELECT id, name FROM items ORDER BY id",
        CallOptions::default(),
    )
    .await?;
    assert_eq!(result.row_count, 2, "returns 2 rows");
    assert_eq!(
        result.rows[0].get("name").and_then(|v| v.as_str()),
        Some("alpha"),
        "first row name matches"
    );
    assert_eq!(
        result.rows[1].get("name").and_then(|v| v.as_str()),
        Some("beta"),
        "second row name matches"
    );

    Ok(())
}
