use super::*;
use crate::{event_store, settings::Settings};

struct Fixture {
    app: Application,
    principal: Principal,
    bus: EventBus,
    root: std::path::PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let (app, mut principal) = setup();
        principal
            .scopes
            .extend(["orchestration:operate".into(), "settings:write".into()]);
        app.auth
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE auth_sessions SET scopes=?1 WHERE session_id='s'",
                [json!(principal.scopes).to_string()],
            )
            .unwrap();
        let root = std::env::temp_dir().join(format!("groups-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let mut db = Connection::open_in_memory().unwrap();
        crate::migrations::run_ported_migrations(&mut db).unwrap();
        db.execute("INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES('p','P',?1,'[]','2026','2026')", [root.to_string_lossy().as_ref()]).unwrap();
        let bus = EventBus::new(db, 64);
        let app = app
            .with_event_bus(bus.clone())
            .with_settings_for_test(Arc::new(Settings::new(root.join("settings.json"))));
        Self {
            app,
            principal,
            bus,
            root,
        }
    }

    async fn call(&self, tag: &str, payload: Value) -> Result<Value, RpcFailure> {
        let req = request(tag, payload);
        self.app.authorize(&self.principal, &req)?;
        self.app.dispatch(self.principal.clone(), req).await
    }

    async fn command(&self, payload: Value) -> Result<Value, RpcFailure> {
        self.call("orchestration.dispatchCommand", payload).await
    }

    async fn enable(&self, enabled: bool) {
        let settings = self
            .call(
                "server.updateSettings",
                json!({"patch":{"threadGroupsEnabled":enabled}}),
            )
            .await
            .unwrap();
        assert_eq!(settings["threadGroupsEnabled"], enabled);
    }

    fn receipt(&self, id: &str) -> Option<event_store::Receipt> {
        self.bus
            .with_autocommit(|db| event_store::get_receipt(db, id, "thread"))
            .unwrap()
            .unwrap()
    }

    fn thread(&self, id: &str) -> Value {
        self.bus.thread_snapshot(id).unwrap().unwrap().1["thread"].clone()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn create(id: &str) -> Value {
    json!({"type":"thread.create","commandId":format!("create-{id}"),"threadId":id,"projectId":"p",
           "title":"Parent","createdBy":"user","creationSource":"web","modelSelection":{"instanceId":"codex","model":"m"},
           "runtimeMode":"auto","interactionMode":"default","branch":null,"worktreePath":null})
}

fn edit(id: &str, command: &str, group: &Value) -> Value {
    json!({"type":"thread.group.set","commandId":command,"threadId":id,"group":group})
}

fn detail(error: RpcFailure) -> Value {
    let RpcFailure::Fail(error) = error else {
        panic!("unexpected RPC failure")
    };
    assert_eq!(error["_tag"], "OrchestrationV2DispatchCommandError");
    assert_eq!(error["commandType"], "thread.group.set");
    error["detail"].clone()
}

#[tokio::test]
async fn group_setting_guards_edits_and_replays_even_noops_and_rejections() {
    let f = Fixture::new();
    assert_eq!(f.app.descriptor["capabilities"]["threadGroups"], true);
    assert_eq!(f.app.settings.snapshot()["threadGroupsEnabled"], false);
    assert!(f
        .call(
            "server.updateSettings",
            json!({"patch":{"threadGroupsEnabled":1}})
        )
        .await
        .is_err());
    let group = json!({"id":"g-1", "name":"Work"});
    let mut input = create("t");
    input["group"] = group.clone();
    f.command(input).await.unwrap();
    let before = f.thread("t");
    assert!(before.get("group").is_none());
    let off = edit("t", "off", &group);
    let error = detail(f.command(off.clone()).await.unwrap_err());
    assert_eq!(
        error,
        "Thread groups is off on this machine. Turn it on in its Settings → Labs."
    );
    f.enable(true).await;
    assert_eq!(detail(f.command(off).await.unwrap_err()), error);
    assert_eq!(f.receipt("off").unwrap().status, "rejected");
    let (cursor, mut live) = f.bus.subscribe_application().unwrap();
    let mut join = edit(
        "t",
        "join",
        &json!({"id":" g-1 ","name":" Work ","extra":true}),
    );
    join["expectedGroup"] = Value::Null;
    let result = f.command(join.clone()).await.unwrap();
    assert_eq!(f.command(join).await.unwrap(), result);
    let thread = f.thread("t");
    assert_eq!(thread["group"], group);
    assert_eq!(thread["updatedAt"], before["updatedAt"]);
    let event = live.try_recv().unwrap();
    assert_eq!(event.event.event_type, "thread.tags-updated");
    assert_eq!(event.event.payload, thread);
    assert_eq!(result, json!({"sequence":event.sequence}));
    assert_eq!(
        f.bus.thread_resume("t", cursor).unwrap().unwrap().1,
        vec![event]
    );
    let (through, changes) = f.bus.shell_resume(cursor).unwrap().unwrap();
    assert_eq!(changes[0]["thread"]["group"], group);
    let mut same = edit("t", "same", &group);
    same["expectedGroup"] = group.clone();
    assert_eq!(f.command(same.clone()).await.unwrap(), result);
    assert_eq!(f.receipt("same").unwrap().status, "accepted");
    let mut stale = edit("t", "stale", &group);
    stale["expectedGroup"] = json!({"id":"g-1","name":"Old"});
    let error = detail(f.command(stale.clone()).await.unwrap_err());
    assert_eq!(
        error,
        "The thread group changed. Review its membership and try again."
    );
    let mut wrong = edit("t", "wrong", &Value::Null);
    wrong["expectedGroup"] = Value::Null;
    assert_eq!(detail(f.command(wrong).await.unwrap_err()), error);
    assert!(live.try_recv().is_err());
    assert_eq!(f.bus.shell_snapshot().unwrap()["snapshotSequence"], through);
    f.enable(false).await;
    assert_eq!(
        f.bus.shell_snapshot().unwrap()["threads"][0]["group"],
        group
    );
    f.enable(true).await;
    f.command(edit("t", "rename", &json!({"id":"g-1","name":"Old"})))
        .await
        .unwrap();
    assert_eq!(detail(f.command(stale).await.unwrap_err()), error);
    assert_eq!(f.command(same).await.unwrap(), result);
    assert_eq!(f.thread("t")["group"]["name"], "Old");
    f.command(edit("t", "leave", &Value::Null)).await.unwrap();
    assert_eq!(f.thread("t").get("group"), Some(&Value::Null));
    assert!(f.bus.shell_snapshot().unwrap()["threads"][0]
        .get("group")
        .is_none());
}

#[tokio::test]
async fn group_wire_validation_precedes_receipts_and_ignores_no_bad_inputs() {
    let f = Fixture::new();
    let mut input = create("t");
    input["group"] = Value::Null;
    assert!(f.command(input.clone()).await.is_err());
    assert!(f.receipt("create-t").is_none());
    f.enable(true).await;
    let valid = json!({"id":"_".repeat(64),"name":"😀".repeat(40)});
    input["group"] = valid.clone();
    f.command(input).await.unwrap();
    assert_eq!(f.thread("t")["group"], valid);
    let mut missing = edit("t", "invalid", &Value::Null);
    missing.as_object_mut().unwrap().remove("group");
    assert!(f.command(missing).await.is_err());
    for invalid in [
        json!([]),
        json!({}),
        json!(true),
        json!({"id":" ","name":"x"}),
        json!({"id":"a/b","name":"x"}),
        json!({"id":"a".repeat(65),"name":"x"}),
        json!({"id":"x","name":null}),
        json!({"id":"x","name":"  "}),
        json!({"id":"x","name":"a\nb"}),
        json!({"id":"x","name":"😀".repeat(41)}),
    ] {
        for field in ["group", "expectedGroup"] {
            let mut command = edit("t", "invalid", &Value::Null);
            command[field] = invalid.clone();
            assert!(f.command(command).await.is_err(), "{field} {invalid}");
        }
    }
    assert!(f.receipt("invalid").is_none());
    assert_eq!(f.thread("t")["group"], valid);
}

#[tokio::test]
async fn group_launch_only_groups_new_threads_while_enabled() {
    let f = Fixture::new();
    let mut launch = create("t");
    launch["workspaceStrategy"] = json!({"type":"root"});
    launch["group"] = Value::Null;
    let rpc = "orchestration.launchThread";
    assert!(f.call(rpc, launch.clone()).await.is_err());
    assert!(f.receipt("create-t").is_none());
    let group = json!({"id":"g", "name":"Focus"});
    launch["group"] = group.clone();
    let off = f.call(rpc, launch.clone()).await.unwrap();
    assert!(off["projection"]["thread"].get("group").is_none());
    f.enable(true).await;
    launch["commandId"] = json!("launch");
    launch["threadId"] = json!("new");
    let first = f.call(rpc, launch.clone()).await.unwrap();
    assert_eq!(first["projection"]["thread"]["group"], group);
    launch["group"] = json!({"id":"b","name":"Other"});
    let replay = f.call(rpc, launch.clone()).await.unwrap();
    assert_eq!(replay["resumed"], true);
    assert_eq!(replay["projection"]["thread"]["group"], group);
    launch["commandId"] = json!("reuse");
    launch["reuseExistingThread"] = json!(true);
    let reused = f.call(rpc, launch).await.unwrap();
    assert_eq!(reused["projection"]["thread"]["group"], group);
}

#[tokio::test]
async fn group_fork_creates_once_then_inherits_but_never_for_side_chats_or_when_off() {
    let f = Fixture::new();
    f.enable(true).await;
    let mut parent = create("p");
    parent["title"] = json!("Parent\n   title");
    f.command(parent).await.unwrap();
    f.bus.commit(|tx| {
        let run = json!({"id":"r","threadId":"p","ordinal":1,"status":"completed"});
        tx.execute("INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json) VALUES('r','p',1,'codex','completed','2026','2026',?1)", [run.to_string()])?;
        Ok(((), vec![]))
    }).unwrap();
    let fork = |id: &str, side: bool| {
        json!({"type":"thread.fork","commandId":id,"targetThreadId":id,
        "sourceThreadId":"p","sourcePoint":{"type":"run","runId":"r"},"sideChat":side,
        "title":"Child","createdBy":"user","creationSource":"web"})
    };
    let before = f.thread("p");
    let (_, mut live) = f.bus.subscribe_application().unwrap();
    let result = f.command(fork("a", false)).await.unwrap();
    assert_eq!(f.command(fork("a", false)).await.unwrap(), result);
    let source = f.thread("p");
    let group = &source["group"];
    assert_eq!(source["updatedAt"], before["updatedAt"]);
    assert_eq!(group["name"], "Parent title");
    assert!(uuid::Uuid::parse_str(group["id"].as_str().unwrap()).is_ok());
    let target = live.try_recv().unwrap();
    assert_eq!(target.event.event_type, "thread.created");
    assert_eq!(&target.event.payload["group"], group);
    let change = live.try_recv().unwrap();
    assert_eq!(change.event.stream_id, "p");
    assert_eq!(change.event.event_type, "thread.tags-updated");
    assert_eq!(change.event.payload, source);
    let transfer = live.try_recv().unwrap();
    assert_eq!(transfer.event.event_type, "context-transfer.created");
    assert_eq!(result["sequence"], transfer.sequence);
    assert!(live.try_recv().is_err());
    f.command(fork("b", false)).await.unwrap();
    f.command(fork("side", true)).await.unwrap();
    f.enable(false).await;
    f.command(fork("off", false)).await.unwrap();
    let shell = f.bus.shell_snapshot().unwrap();
    for thread in shell["threads"].as_array().unwrap() {
        if matches!(thread["id"].as_str(), Some("off" | "side")) {
            assert!(thread.get("group").is_none());
        } else {
            assert_eq!(&thread["group"], group);
        }
    }
    f.enable(true).await;
    f.command(edit("p", "leave", &Value::Null)).await.unwrap();
    f.command(fork("c", false)).await.unwrap();
    assert_ne!(f.thread("p")["group"]["id"], group["id"]);
}

#[tokio::test]
async fn group_join_inherits_latest_wake_but_not_when_attention_is_needed() {
    let f = Fixture::new();
    f.enable(true).await;
    let group = json!({"id":"g","name":"Sleepers"});
    for day in ["25", "20"] {
        let mut sleeper = create(day);
        sleeper["group"] = group.clone();
        f.command(sleeper).await.unwrap();
        f.command(
            json!({"type":"thread.snooze","commandId":day,"threadId":day,
            "snoozedUntil":format!("2099-07-{day}T00:00:00.000Z")}),
        )
        .await
        .unwrap();
    }
    f.command(create("t")).await.unwrap();
    f.command(edit("t", "join", &group)).await.unwrap();
    let t = f.thread("t");
    assert_eq!(t["snoozedUntil"], "2099-07-25T00:00:00.000Z");
    assert_eq!(t["snoozedAt"], t["updatedAt"]);
    f.command(create("needs-user")).await.unwrap();
    f.bus.commit(|tx| {
        tx.execute("INSERT INTO orchestration_v2_projection_runtime_requests(runtime_request_id,thread_id,node_id,kind,status,created_at,payload_json) VALUES('req','needs-user','node','user_input','pending','2026',?1)", [json!({"id":"req","kind":"user_input"}).to_string()])?;
        Ok(((), vec![]))
    }).unwrap();
    f.command(edit("needs-user", "question", &group))
        .await
        .unwrap();
    assert!(f.thread("needs-user")["snoozedUntil"].is_null());
    f.command(create("another")).await.unwrap();
    f.command(edit("another", "mixed", &group)).await.unwrap();
    assert!(f.thread("another")["snoozedUntil"].is_null());
}
