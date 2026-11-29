//! Thread settings: runtime mode, interaction mode, model selection and provider.

use serde::Deserialize;
use serde_json::{Value, json};

use crate::store::{Draft, Tx};

use super::{
    Effect, Outcome, active_run, decode, live_thread, normalize_model_selection, patch_thread,
    reject, thread_patch,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadSetting {
    thread_id: String,
    runtime_mode: Option<Value>,
    interaction_mode: Option<Value>,
}

pub(super) fn thread_runtime_mode_set(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: ThreadSetting = decode(command)?;
    patch_thread(
        tx,
        &c.thread_id,
        "thread.runtime-mode-updated",
        true,
        |t, _| {
            t["runtimeMode"] = c.runtime_mode.unwrap_or(Value::Null);
        },
    )?;
    Ok(vec![])
}

pub(super) fn thread_interaction_mode_set(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: ThreadSetting = decode(command)?;
    patch_thread(
        tx,
        &c.thread_id,
        "thread.interaction-mode-updated",
        true,
        |t, _| {
            t["interactionMode"] = c.interaction_mode.unwrap_or(Value::Null);
        },
    )?;
    Ok(vec![])
}

/// A model change on the thread's instance changes the thread, and goes to a running provider
/// turn as `ApplyModelSelection` (the runner checks that a turn runs). A change of instance is
/// a provider switch, as `Orchestrator.ts` plans it for `thread.model-selection.set`.
pub(super) fn thread_model_selection_set(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let Some(selection) = command
        .get("modelSelection")
        .filter(|s| s.is_object())
        .map(normalize_model_selection)
    else {
        return reject("modelSelection is required.");
    };
    if live_thread(tx, &thread_id)?["providerInstanceId"] != selection["instanceId"] {
        return switch_provider(tx, &command, selection);
    }
    // The provider's plan (`Engine::plan_selection`; `decideProviderSessionTransition`).
    let transition = &command["selectionTransition"];
    match transition["type"].as_str() {
        Some("reject") => {
            return reject(
                transition["reason"]
                    .as_str()
                    .unwrap_or("The provider refused this model change."),
            );
        }
        // No handoff here: a new native thread would lose the conversation.
        Some("create_with_handoff") => {
            return reject("This provider needs a new conversation for this model.");
        }
        Some("restart_session") => {
            // `restart_and_resume`: the live session is released; a busy thread keeps it.
            if active_run(tx, &thread_id)?.is_some() {
                return reject(format!(
                    "Thread {thread_id} is running; change the model between turns."
                ));
            }
            patch_thread(
                tx,
                &thread_id,
                "thread.model-selection-updated",
                true,
                |t, _| {
                    t["modelSelection"] = selection;
                },
            )?;
            return Ok(vec![Effect::CloseSession { thread_id }]);
        }
        _ => {}
    }
    patch_thread(
        tx,
        &thread_id,
        "thread.model-selection-updated",
        true,
        |t, _| {
            t["modelSelection"] = selection.clone();
        },
    )?;
    Ok(vec![Effect::ApplyModelSelection {
        thread_id,
        selection,
    }])
}

/// Ends the thread's provider session. The next turn opens a new one.
pub(super) fn provider_session_detach(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    live_thread(tx, &thread_id)?;
    if active_run(tx, &thread_id)?.is_some() {
        return reject(format!(
            "Thread {thread_id} is running; stop it before detaching its session."
        ));
    }
    let session_id = command["providerSessionId"].as_str().unwrap_or_default();
    if let Some(mut session) = tx.entity(&thread_id, "providerSessions", session_id)? {
        session["status"] = json!("stopped");
        session["updatedAt"] = json!(tx.now());
        tx.append(Draft::new(&thread_id, "provider-session.updated", session).payload_instance())?;
    }
    Ok(vec![Effect::CloseSession { thread_id }])
}

/// `provider.switch`: the next turn runs on another provider instance. That run carries the
/// conversation's history to the new provider (`provider_handoff.rs`).
pub(super) fn provider_switch(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default();
    if active_run(tx, thread_id)?.is_some() {
        return reject(format!(
            "Thread {thread_id} is running; switch providers between turns."
        ));
    }
    let selection = normalize_model_selection(&command["modelSelection"]);
    switch_provider(tx, &command, selection)
}

/// Moves the thread to `selection`. A change of instance is refused while a run is active,
/// clears the active provider thread and closes the session.
fn switch_provider(tx: &mut Tx<'_>, command: &Value, selection: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let switching = live_thread(tx, &thread_id)?["providerInstanceId"] != selection["instanceId"];
    if switching && active_run(tx, &thread_id)?.is_some() {
        return reject(format!(
            "Thread {thread_id} is running; switch providers between turns."
        ));
    }
    thread_patch(tx, command, "thread.provider-switched", |t, now| {
        t["providerInstanceId"] = selection["instanceId"].clone();
        t["modelSelection"] = selection;
        if switching {
            t["activeProviderThreadId"] = Value::Null;
        }
        t["updatedAt"] = json!(now);
        Ok(())
    })?;
    Ok(if switching {
        vec![Effect::CloseSession { thread_id }]
    } else {
        vec![]
    })
}
