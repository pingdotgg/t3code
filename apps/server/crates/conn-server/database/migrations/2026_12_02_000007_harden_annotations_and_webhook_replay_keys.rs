use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    laravel::db::query!(tx, "ALTER TABLE annotations ADD COLUMN screenshot_file TEXT")
        .statement()
        .await?;

    // Deduplicate any pre-existing duplicate `(task_id, replay_key, delivery_id)` rows before
    // adding the unique index that enables atomic `ON CONFLICT` upserts.
    laravel::db::query!(
        tx,
        "DELETE FROM scheduled_task_webhook_replay_keys
         WHERE rowid NOT IN (
             SELECT MAX(rowid)
             FROM scheduled_task_webhook_replay_keys
             GROUP BY task_id, replay_key, delivery_id
         )"
    )
    .delete()
    .await?;

    laravel::db::query!(
        tx,
        "CREATE UNIQUE INDEX IF NOT EXISTS scheduled_task_webhook_replay_keys_unique
         ON scheduled_task_webhook_replay_keys (task_id, replay_key, delivery_id)"
    )
    .statement()
    .await?;

    Ok(())
}
