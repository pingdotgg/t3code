//! Workspace preparation: the `preparing` run and its release or failure.

use serde::Deserialize;
use serde_json::{Value, json};

use crate::store::{Draft, StoreResult, Tx};

use super::run::{finish_run, start_next_queued};
use super::{CommandError, Effect, Outcome, decode, reject};

/// T3's `WORKSPACE_PREPARATION_INPUT`: the item a `preparing` run shows.
pub(super) const WORKSPACE_PREPARATION_INPUT: &str = "Preparing workspace";

pub(super) fn preparation_item_id(run_id: &str) -> String {
    format!("turn-item:workspace-preparation:{run_id}")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreparedRun {
    thread_id: String,
    run_id: String,
    failure: Option<Value>,
}

/// T3's `preparedRunState`: the run still waits in `preparing`, with its preparation item.
fn prepared_run(tx: &Tx<'_>, c: &PreparedRun) -> Result<(Value, Value), CommandError> {
    let run = tx
        .entity(&c.thread_id, "runs", &c.run_id)?
        .filter(|run| run["status"] == "preparing");
    let item = tx.entity(&c.thread_id, "turnItems", &preparation_item_id(&c.run_id))?;
    match (run, item) {
        (Some(run), Some(item)) => Ok((run, item)),
        _ => reject(format!(
            "Run {} is not awaiting workspace preparation.",
            c.run_id
        )),
    }
}

/// `prepared-run.release`: the workspace is ready, so the run starts (`Orchestrator.ts`).
pub(super) fn prepared_run_release(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: PreparedRun = decode(command)?;
    let (mut run, mut item) = prepared_run(tx, &c)?;
    let now = tx.now().to_owned();
    let root = run["rootNodeId"].as_str().map(str::to_owned);
    let draft = |event_type, payload| {
        Draft::new(&c.thread_id, event_type, payload)
            .run(Some(&c.run_id))
            .node(root.as_deref())
    };
    for (field, value) in [
        ("status", json!("completed")),
        ("title", json!("Workspace ready")),
        ("output", json!("Workspace preparation completed.")),
        ("exitCode", json!(0)),
        ("completedAt", json!(now)),
        ("updatedAt", json!(now)),
    ] {
        item[field] = value;
    }
    tx.append(draft("turn-item.updated", item))?;
    run["status"] = json!("starting");
    tx.append(draft("run.updated", run.clone()))?;
    Ok(vec![Effect::StartTurn {
        thread_id: c.thread_id,
        run_id: c.run_id,
    }])
}

/// `prepared-run.fail`: the workspace could not be prepared, so the run fails without
/// reaching its provider, and a delegated child's parent hears of it.
pub(super) fn prepared_run_fail(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: PreparedRun = decode(command)?;
    let (run, mut item) = prepared_run(tx, &c)?;
    let mut failure = c.failure.clone().unwrap_or_else(|| json!({}));
    let now = tx.now().to_owned();
    for (field, value) in [
        ("status", json!("failed")),
        ("title", json!("Workspace preparation failed")),
        ("output", failure["message"].clone()),
        ("exitCode", json!(1)),
        ("completedAt", json!(now)),
        ("updatedAt", json!(now)),
    ] {
        item[field] = value;
    }
    tx.append(
        Draft::new(&c.thread_id, "turn-item.updated", item)
            .run(Some(&c.run_id))
            .node(run["rootNodeId"].as_str()),
    )?;
    failure["code"] = json!("workspace_preparation_failed");
    finish_run(tx, &c.thread_id, &c.run_id, "failed", Some(failure))?;
    let mut effects = crate::families::on_run_end(tx, &c.thread_id, &c.run_id)?;
    // T3's run end starts the queue: a `validation_error` in a checkout that exists holds none.
    effects.extend(start_next_queued(tx, &c.thread_id, None)?);
    Ok(effects)
}

/// Ends a run's "Preparing workspace" item while it still runs, as T3 does when an archive
/// cancels the run or a Stop interrupts it before its provider starts.
pub(super) fn end_preparation_item(
    tx: &mut Tx<'_>,
    thread_id: &str,
    run: &Value,
    status: &str,
    title: &str,
    output: Option<&str>,
) -> StoreResult<()> {
    let run_id = run["id"].as_str().unwrap_or_default();
    let Some(mut item) = tx
        .entity(thread_id, "turnItems", &preparation_item_id(run_id))?
        .filter(|item| item["status"] == "running")
    else {
        return Ok(());
    };
    let now = tx.now().to_owned();
    item["status"] = json!(status);
    item["title"] = json!(title);
    if let Some(output) = output {
        item["output"] = json!(output);
    }
    item["completedAt"] = json!(now);
    item["updatedAt"] = json!(now);
    tx.append(
        Draft::new(thread_id, "turn-item.updated", item)
            .run(Some(run_id))
            .node(run["rootNodeId"].as_str()),
    )?;
    Ok(())
}
