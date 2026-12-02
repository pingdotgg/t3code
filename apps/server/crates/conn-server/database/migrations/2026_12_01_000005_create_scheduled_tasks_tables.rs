use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("scheduled_tasks", |table| {
            table.string("task_id").primary();
            table.text("title");
            table.long_text("prompt");
            table.boolean("enabled").default(true);
            table.long_text("schedule_json");
            table.string("project_id");
            table.string("thread_id").nullable();
            table.string("thread_mode").nullable();
            table.long_text("workspace_strategy_json");
            table.long_text("model_selection_json");
            table.string("runtime_mode");
            table.string("interaction_mode");
            table.string("created_by");
            table.string("creation_source");
            table.string("created_at");
            table.string("updated_at");
            table.string("next_run_at").nullable();
            table.string("last_run_at").nullable();
            table.string("last_run_status");
            table.text("last_run_error").nullable();
            table.big_integer("run_count").default(0);
            table.string("webhook_token").nullable();
            table.text("webhook_secret").nullable();

            table.index(["thread_id"]);
            table.index(["enabled", "next_run_at"]);
        })
        .await?;

    laravel::db::query!(
        tx,
        "CREATE INDEX scheduled_tasks_created_at_task_id_index
         ON scheduled_tasks (created_at DESC, task_id ASC)"
    )
    .statement()
    .await?;

    tx.schema()
        .create("scheduled_task_webhook_deliveries", |table| {
            table.string("delivery_id").primary();
            table.string("task_id");
            table.string("received_at");
            table.string("method");
            table.text("query");
            table.long_text("headers_json");
            table.long_text("body");
            table.big_integer("body_bytes");
            table.boolean("body_truncated").default(false);
            table.string("outcome");
            table.boolean("signature_verified").default(false);
            table.text("missing_fields_json");
            table.long_text("rendered_prompt").nullable();
            table.text("error").nullable();

            table.index(["task_id", "received_at"]);
        })
        .await?;

    tx.schema()
        .create("scheduled_task_webhook_replay_keys", |table| {
            table.string("task_id");
            table.string("replay_key");
            table.string("delivery_id");
            table.big_integer("expires_at");

            table.index(["task_id", "replay_key"]);
            table.index(["delivery_id"]);
        })
        .await
}
