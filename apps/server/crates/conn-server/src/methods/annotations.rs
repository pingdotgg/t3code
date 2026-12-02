//! `annotations.*`: the store in `services::annotations`, as the T3 server mounts it
//! (`apps/server/src/wsFork.ts`). Owner: the Conn-only areas track.
//!
//! Scopes: `scopes.rs` (subscribe needs `orchestration:read`, the writes `preview:operate`).

use conn_contract::{AnnotationCreateInput, AnnotationProjectInput, AnnotationRemoveInput};
use serde_json::json;
use tokio::sync::mpsc;

use super::Deps;
use crate::{
    services::annotations::{AnnotationError, Annotations, is_annotation_id},
    table::{Failure, MethodTable},
};

fn fail(error: &AnnotationError) -> Failure {
    Failure::Fail(error.to_contract())
}

/// `AnnotationId`'s pattern is part of the schema: an id outside it does not decode.
fn require_ids<'a>(mut ids: impl Iterator<Item = &'a String>) -> Result<(), Failure> {
    match ids.find(|id| !is_annotation_id(id)) {
        Some(id) => Err(Failure::die(format!(
            "Expected a string matching the RegExp ^[a-zA-Z0-9][a-zA-Z0-9_-]{{0,199}}$, got {id:?}"
        ))),
        None => Ok(()),
    }
}

pub(super) fn register(table: &mut MethodTable, deps: &Deps) {
    let Some(store) = deps.features.annotations.clone() else {
        return;
    };

    let annotations = store.clone();
    table.stream(
        "annotations.subscribe",
        move |_, input: AnnotationProjectInput| {
            let annotations = annotations.clone();
            async move {
                let mut lists = annotations
                    .subscribe(&input.project_id)
                    .await
                    .map_err(|e| fail(&e))?;
                let (tx, rx) = mpsc::channel(1);
                tokio::spawn(async move {
                    while let Some(list) = lists.recv().await {
                        if tx.send(list.map_err(|e| fail(&e))).await.is_err() {
                            return;
                        }
                    }
                });
                Ok(rx)
            }
        },
    );

    let annotations = store.clone();
    table.unary(
        "annotations.create",
        move |_, input: AnnotationCreateInput| {
            let annotations = annotations.clone();
            async move {
                require_ids(std::iter::once(&input.annotation.id))?;
                annotations
                    .create(&input.project_id, input.annotation)
                    .await
                    .map(|annotation| json!({ "annotation": annotation }))
                    .map_err(|e| fail(&e))
            }
        },
    );

    let annotations: Annotations = store;
    table.unary(
        "annotations.remove",
        move |_, input: AnnotationRemoveInput| {
            let annotations = annotations.clone();
            async move {
                require_ids(input.ids.iter().flatten())?;
                annotations
                    .remove(&input.project_id, input.ids, input.scope)
                    .await
                    .map(|removed| json!({ "removedIds": removed }))
                    .map_err(|e| fail(&e))
            }
        },
    );
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use conn_engine::BoxFuture;
    use serde_json::json;

    use super::register;
    use crate::{
        laravel_app::AppHandle,
        methods::Deps,
        services::{
            annotations::{Annotations, ProjectLookup},
            clock::SystemClock,
        },
        table::{CallContext, Failure, Handler, MethodTable},
    };

    #[derive(Debug)]
    struct OneProject(String);

    impl ProjectLookup for OneProject {
        fn exists(&self, project_id: String) -> BoxFuture<'_, Result<bool, String>> {
            let ok = self.0 == project_id;
            Box::pin(std::future::ready(Ok(ok)))
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn rpc_create_subscribe_and_remove_round_trip_through_app_sqlite() {
        let dir =
            std::env::temp_dir().join(format!("conn-annotations-rpc-{}", conn_support::uuid_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let app = AppHandle::boot_with_options(&dir, None, None)
            .await
            .expect("boot app");
        let store = Annotations::new(
            app.clone(),
            &dir,
            Arc::new(SystemClock),
            Arc::new(OneProject("proj-1".into())),
        );
        let mut table = MethodTable::new();
        register(
            &mut table,
            &Deps {
                features: crate::feature_ports::ServerFeatures {
                    annotations: Some(store),
                    ..Default::default()
                },
                ..Deps::default()
            },
        );
        let Some(Handler::Stream(subscribe)) = table.get("annotations.subscribe") else {
            panic!("missing annotations.subscribe");
        };
        let Some(Handler::Unary(create)) = table.get("annotations.create") else {
            panic!("missing annotations.create");
        };
        let Some(Handler::Unary(remove)) = table.get("annotations.remove") else {
            panic!("missing annotations.remove");
        };

        let mut stream = subscribe(CallContext::default(), json!({"projectId": "proj-1"}))
            .await
            .expect("subscribe");
        assert_eq!(
            stream.recv().await.expect("first").expect("ok"),
            json!({"annotations": []}),
            "initial list is empty"
        );

        let created = create(
            CallContext::default(),
            json!({
                "projectId": "proj-1",
                "annotation": {"id": "a-1", "comment": "Tighten padding"}
            }),
        )
        .await
        .expect("create");
        assert_eq!(created["annotation"]["number"], 1, "first number is 1");
        let live = stream.recv().await.expect("live").expect("ok");
        assert_eq!(
            live["annotations"][0]["id"], "a-1",
            "subscriber receives live create"
        );

        let removed = remove(
            CallContext::default(),
            json!({"projectId": "proj-1", "ids": ["a-1"]}),
        )
        .await
        .expect("remove");
        assert_eq!(
            removed,
            json!({"removedIds": ["a-1"]}),
            "remove returns removedIds"
        );
        let live_after = stream.recv().await.expect("live after remove").expect("ok");
        assert_eq!(
            live_after,
            json!({"annotations": []}),
            "subscriber receives live removal"
        );

        assert!(
            matches!(
                create(
                    CallContext::default(),
                    json!({"projectId": "proj-1", "annotation": {"id": "../bad", "comment": "x"}})
                )
                .await,
                Err(Failure::Die(_))
            ),
            "invalid annotation id fails decoding"
        );

        drop(stream);
        drop(table);
        app.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
