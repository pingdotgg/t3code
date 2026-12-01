//! Runtime requests: answers, dismissals and their settled rows.

use serde::Deserialize;
use serde_json::{Value, json};

use crate::store::{Draft, StoreResult, Tx};

use super::message::{is_native_maintenance, message_dispatch};
use super::stop::interrupt_request;
use super::{CommandError, Effect, Outcome, active_run, decode, live_thread, reject};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeRequestRespond {
    command_id: String,
    thread_id: String,
    request_id: String,
    decision: Option<Value>,
    feedback: Option<String>,
    answers: Option<Value>,
    attachments_by_question_id: Option<Value>,
}

pub(super) fn runtime_request_respond(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let c: RuntimeRequestRespond = decode(command)?;
    live_thread(tx, &c.thread_id)?;
    let Some(mut request) = tx.entity(&c.thread_id, "runtimeRequests", &c.request_id)? else {
        return reject(format!("Request {} does not exist.", c.request_id));
    };
    if request["status"] != "pending" {
        return reject("This request was already answered or has expired.");
    }
    let declined = matches!(
        c.decision.as_ref().and_then(Value::as_str),
        Some("decline" | "cancel")
    );
    let node = request["nodeId"].as_str().map(str::to_owned);
    // A question the provider can no longer take live (an imported or async one) is answered
    // with a user message that starts a turn (T3's `responseCapability.type: message`).
    let is_message = request["responseCapability"]["type"] == "message";
    let message_reply = match is_message {
        true if !declined => {
            let item = node
                .as_deref()
                .map(|node| request_item(tx, &c, node))
                .transpose()?
                .flatten()
                .filter(|item| item["type"] == "user_input_request");
            let Some(item) = item else {
                return reject("The question for this request was not found.");
            };
            let answers = c.answers.as_ref().and_then(Value::as_object);
            Some(
                async_reply(&item, answers, c.attachments_by_question_id.as_ref())
                    .map_err(|e| CommandError::Rejected(e.into()))?,
            )
        }
        _ => None,
    };
    request["status"] = json!("resolved");
    request["resolvedAt"] = json!(tx.now());
    if let Some(decision) = &c.decision {
        request["decision"] = decision.clone();
    }
    if let Some(feedback) = &c.feedback {
        request["feedback"] = json!(feedback);
    }
    if let Some(answers) = &c.answers {
        request["answers"] = answers.clone();
    }
    let instance = respond_instance(tx, &c.thread_id, &request)?;
    tx.append(
        Draft::new(&c.thread_id, "runtime-request.updated", request)
            .node(node.as_deref())
            .provider_instance(instance.as_deref()),
    )?;
    settle_request_rows(tx, &c, node.as_deref(), instance.as_deref())?;
    let mut effects = crate::families::on_child_request(tx, &c.thread_id, &c.request_id)?;
    if is_message {
        if let Some(text) = message_reply {
            effects.extend(async_answer(tx, &c, text)?);
        }
        return Ok(effects);
    }
    effects.push(Effect::Respond {
        thread_id: c.thread_id,
        request: json!({
            "requestId": c.request_id,
            "decision": c.decision,
            "feedback": c.feedback,
            "answers": c.answers,
        }),
    });
    Ok(effects)
}

/// The request's approval or question item on its node.
fn request_item(
    tx: &Tx<'_>,
    c: &RuntimeRequestRespond,
    node_id: &str,
) -> StoreResult<Option<Value>> {
    Ok(tx
        .entities_where(&c.thread_id, "turnItems", "nodeId", node_id)?
        .into_iter()
        .filter(|item| {
            matches!(
                item["type"].as_str(),
                Some("approval_request" | "user_input_request")
            ) && item["requestId"] == c.request_id.as_str()
        })
        .min_by_key(|item| item["ordinal"].as_u64().unwrap_or(u64::MAX)))
}

/// A non-blank string, or a non-empty list of non-blank strings (T3's
/// `isMessageQuestionAnswer`). A `{answers: [...]}` object counts as its list.
fn message_answer(answer: &Value) -> Option<String> {
    let answer = answer.get("answers").unwrap_or(answer);
    let blank = |text: &str| text.trim().is_empty();
    match answer {
        Value::String(text) if !blank(text) => Some(text.trim().to_owned()),
        Value::Array(list) if !list.is_empty() => {
            let parts: Option<Vec<&str>> = list
                .iter()
                .map(|v| v.as_str().filter(|text| !blank(text)))
                .collect();
            Some(parts?.join(", ").trim().to_owned())
        }
        _ => None,
    }
}

/// The user's reply to an async question: each answered question and its answer, in the
/// question's order (`runtime-request.respond` in T3's `Orchestrator`). A skipped optional
/// question is left out; a skipped required one, or an extra blank answer, is refused.
fn async_reply(
    item: &Value,
    answers: Option<&serde_json::Map<String, Value>>,
    attachments: Option<&Value>,
) -> Result<String, &'static str> {
    const UNANSWERED: &str = "Answer each question before sending.";
    let questions = item["questions"].as_array().map_or(&[][..], Vec::as_slice);
    let empty = serde_json::Map::new();
    let answers = answers.unwrap_or(&empty);
    let known = |id: &str| questions.iter().any(|q| q["id"] == id);
    if !answers
        .iter()
        .all(|(id, answer)| known(id) || message_answer(answer).is_some())
    {
        return Err(UNANSWERED);
    }
    let mut replies = vec![];
    for question in questions {
        let id = question["id"].as_str().unwrap_or_default();
        let answer = answers.get(id);
        let label = question["question"].as_str().unwrap_or_default();
        match answer.and_then(message_answer) {
            Some(text) => replies.push(format!("{label}\n{text}")),
            None if question["multiSelect"] == true
                && question["required"] != true
                && answer.and_then(Value::as_array).is_some_and(Vec::is_empty) =>
            {
                replies.push(format!("{label}\nNone selected"))
            }
            None if attachments
                .and_then(|map| map.get(id))
                .and_then(Value::as_array)
                .is_some_and(|images| !images.is_empty()) =>
            {
                replies.push(label.to_owned())
            }
            // Clients send "" for a skipped optional question.
            None if question["required"] == false => {}
            None => return Err(UNANSWERED),
        }
    }
    if replies.is_empty() {
        return Err("Enter an answer before sending.");
    }
    Ok(replies.join("\n\n"))
}

/// A child completion may join a running turn only while it can do so without
/// restarting, interrupting a tool, or attaching to a different attempt.
pub(crate) fn can_steer_delegated_wake(
    tx: &Tx<'_>,
    thread_id: &str,
    run: &Value,
) -> StoreResult<bool> {
    if run["status"] != "running"
        || run["activeAttemptId"].is_null()
        || !session_steering(tx, thread_id, run, true)?
        || interrupt_request(tx, thread_id, run["id"].as_str().unwrap_or_default())?.is_some()
    {
        return Ok(false);
    }
    if let Some(id) = run["userMessageId"].as_str()
        && tx
            .entity(thread_id, "messages", id)?
            .is_some_and(|message| is_native_maintenance(&message))
    {
        return Ok(false);
    }
    let thread = tx.thread(thread_id)?.unwrap_or_default();
    if thread["modelSelection"]["instanceId"].is_string()
        && thread["modelSelection"]["instanceId"] != run["providerInstanceId"]
    {
        return Ok(false);
    }
    Ok(tx
        .entities_where(thread_id, "providerTurns", "status", "running")?
        .iter()
        .any(|turn| turn["runAttemptId"] == run["activeAttemptId"]))
}

/// Whether the provider session the run's provider thread is on steers a running turn.
fn session_steers(tx: &Tx<'_>, thread_id: &str, run: &Value) -> StoreResult<bool> {
    session_steering(tx, thread_id, run, false)
}

fn session_steering(
    tx: &Tx<'_>,
    thread_id: &str,
    run: &Value,
    preserve_tools: bool,
) -> StoreResult<bool> {
    let Some(provider_thread) = run["providerThreadId"]
        .as_str()
        .map(|id| tx.entity(thread_id, "providerThreads", id))
        .transpose()?
        .flatten()
    else {
        return Ok(false);
    };
    let Some(session) = provider_thread["providerSessionId"]
        .as_str()
        .map(|id| tx.entity(thread_id, "providerSessions", id))
        .transpose()?
        .flatten()
    else {
        return Ok(false);
    };
    let caps = &session["capabilities"]["turns"];
    Ok(caps["supportsActiveSteering"] == true
        && (!preserve_tools || caps["activeSteeringInterruptsTools"] != true))
}

/// Sends the async answer as the user's message: it steers the active run, or queues or
/// starts a turn, with a stable id so a second answer cannot add another.
fn async_answer(tx: &mut Tx<'_>, c: &RuntimeRequestRespond, text: String) -> Outcome {
    // It steers only into a provider turn that runs; a run still starting gets the answer
    // as its own later run (T3's `getRunningTurnContext` admission). A session that cannot
    // steer declines it at delivery, and the answer then queues.
    let running = match active_run(tx, &c.thread_id)? {
        Some(run) if run["status"] == "running" => tx
            .entities_where(&c.thread_id, "providerTurns", "status", "running")?
            .iter()
            .any(|turn| turn["nodeId"] == run["rootNodeId"])
            .then_some(run),
        _ => None,
    };
    // Only a session that steers live takes it into the turn (`supportsActiveSteering`).
    let running = match running {
        Some(run) if session_steers(tx, &c.thread_id, &run)? => Some(run),
        _ => None,
    };
    // A steer accepted after Stop never reaches the agent: refused, so the answer can be sent
    // again (T3's `stopReachedRun`).
    if let Some(run) = &running {
        let id = run["id"].as_str().unwrap_or_default();
        if interrupt_request(tx, &c.thread_id, id)?.is_some() {
            return reject(format!(
                "Target run {id} is stopping and cannot be steered."
            ));
        }
    }
    let dispatch_mode = match running {
        Some(run) => json!({"type": "steer_active", "targetRunId": run["id"]}),
        None => json!({"type": "queue_after_active"}),
    };
    message_dispatch(
        tx,
        json!({
            "type": "message.dispatch",
            "commandId": c.command_id,
            "threadId": c.thread_id,
            "messageId": format!("async-answer:{}", c.request_id),
            "text": text,
            "attachments": c.attachments_by_question_id.as_ref().and_then(Value::as_object).into_iter()
                .flat_map(|map| map.values()).filter_map(Value::as_array).flatten().collect::<Vec<_>>(),
            "createdBy": "user",
            "creationSource": "server",
            "dispatchMode": dispatch_mode,
        }),
    )
}

/// The instance T3 names on a response's events: the live session's when the request is
/// answered through one, else none (`dispatchRuntimeRequestRespond`).
fn respond_instance(tx: &Tx<'_>, thread_id: &str, request: &Value) -> StoreResult<Option<String>> {
    let capability = &request["responseCapability"];
    let Some(session) = capability["providerSessionId"]
        .as_str()
        .filter(|_| capability["type"] == "live")
    else {
        return Ok(None);
    };
    Ok(tx
        .entity(thread_id, "providerSessions", session)?
        .and_then(|row| row["providerInstanceId"].as_str().map(str::to_owned)))
}

/// The answered request's node and its turn item end (`runtime-request.respond` in T3's
/// `Orchestrator`): `cancelled` for a declined or cancelled request, else `completed`; a
/// question's item carries the answer (`questionAnswer`).
fn settle_request_rows(
    tx: &mut Tx<'_>,
    c: &RuntimeRequestRespond,
    node_id: Option<&str>,
    instance: Option<&str>,
) -> StoreResult<()> {
    let Some(node_id) = node_id else {
        return Ok(());
    };
    let status = match c.decision.as_ref().and_then(Value::as_str) {
        Some("decline" | "cancel") => "cancelled",
        _ => "completed",
    };
    let now = tx.now().to_owned();
    if let Some(mut node) = tx.entity(&c.thread_id, "nodes", node_id)? {
        node["status"] = json!(status);
        node["completedAt"] = json!(now);
        let run = node["runId"].as_str().map(str::to_owned);
        tx.append(
            Draft::new(&c.thread_id, "node.updated", node)
                .run(run.as_deref())
                .node(Some(node_id))
                .provider_instance(instance),
        )?;
    }
    if let Some(mut item) = request_item(tx, c, node_id)? {
        if item["type"] == "user_input_request"
            && let Some(answers) = &c.answers
        {
            // T3 keeps each question's answer list (`{answers: [...]}` → `[...]`).
            let answers: serde_json::Map<String, Value> = answers
                .as_object()
                .into_iter()
                .flatten()
                .map(|(id, answer)| {
                    let answer = answer
                        .get("answers")
                        .cloned()
                        .unwrap_or_else(|| answer.clone());
                    (id.clone(), answer)
                })
                .collect();
            let questions: serde_json::Map<String, Value> = item["questions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|q| Some((q["id"].as_str()?.to_owned(), q["question"].clone())))
                .collect();
            item["questionAnswer"] = json!({
                "requestId": c.request_id,
                "answers": answers,
                "attachmentsByQuestionId": c.attachments_by_question_id.clone().unwrap_or_else(|| json!({})),
                "questionTextById": questions,
            });
        }
        item["status"] = json!(status);
        item["completedAt"] = json!(now);
        item["updatedAt"] = json!(now);
        let run = item["runId"].as_str().map(str::to_owned);
        tx.append(
            Draft::new(&c.thread_id, "turn-item.updated", item)
                .run(run.as_deref())
                .node(Some(node_id))
                .provider_instance(instance),
        )?;
    }
    Ok(())
}

/// Dismisses a pending user question without an answer: the provider gets an empty answer.
pub(super) fn thread_user_input_dismiss(tx: &mut Tx<'_>, command: Value) -> Outcome {
    let thread_id = command["threadId"].as_str().unwrap_or_default().to_owned();
    let request_id = command["requestId"].as_str().unwrap_or_default().to_owned();
    live_thread(tx, &thread_id)?;
    let Some(mut request) = tx.entity(&thread_id, "runtimeRequests", &request_id)? else {
        return reject(format!("Request {request_id} does not exist."));
    };
    if request["status"] != "pending" {
        return Ok(vec![]);
    }
    request["status"] = json!("cancelled");
    request["resolvedAt"] = json!(tx.now());
    let node = request["nodeId"].as_str().map(str::to_owned);
    let instance = respond_instance(tx, &thread_id, &request)?;
    tx.append(
        Draft::new(&thread_id, "runtime-request.updated", request)
            .node(node.as_deref())
            .provider_instance(instance.as_deref()),
    )?;
    let mut effects = crate::families::on_child_request(tx, &thread_id, &request_id)?;
    effects.push(Effect::Respond {
        thread_id,
        request: json!({"requestId": request_id, "decision": "cancel"}),
    });
    Ok(effects)
}
