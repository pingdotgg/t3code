//! Out-of-process database helper binary for Conn.
//!
//! Reads line-delimited JSON [`HelperRequest`]s from stdin, executes them through
//! [`DatabaseRunner`], and writes line-delimited JSON [`HelperResponse`]s to stdout.
//! Exits cleanly on stdin EOF.
#![forbid(unsafe_code)]

use std::sync::Arc;

use conn_database::DatabaseRunner;
use conn_database::protocol::{HelperRequest, HelperResponse};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::sync::Mutex;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let runner = DatabaseRunner::new();
    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let mut stdin = BufReader::new(tokio::io::stdin()).lines();

    while let Some(line) = stdin.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: HelperRequest = match serde_json::from_str(trimmed) {
            Ok(req) => req,
            Err(err) => {
                eprintln!("conn-database-helper: invalid request JSON: {err}");
                continue;
            }
        };
        let response = runner.run(&req.request).await;
        let reply = HelperResponse {
            id: req.id,
            response,
        };
        let mut encoded = serde_json::to_string(&reply)?;
        encoded.push('\n');
        let mut out = stdout.lock().await;
        out.write_all(encoded.as_bytes()).await?;
        out.flush().await?;
    }

    runner.close_all().await;
    Ok(())
}
