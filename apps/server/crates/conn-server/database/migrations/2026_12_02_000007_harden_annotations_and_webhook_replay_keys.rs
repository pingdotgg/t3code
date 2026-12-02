use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    laravel::db::query!(tx, "ALTER TABLE annotations ADD COLUMN screenshot_file TEXT")
        .statement()
        .await?;

    // Preserve the longest replay-protection window (`MAX(expires_at)`) on the surviving row
    // before deleting duplicate `(task_id, replay_key, delivery_id)` rows and adding the unique
    // index that enables atomic `ON CONFLICT` upserts.
    laravel::db::query!(
        tx,
        "UPDATE scheduled_task_webhook_replay_keys
         SET expires_at = (
             SELECT MAX(inner_rk.expires_at)
             FROM scheduled_task_webhook_replay_keys AS inner_rk
             WHERE inner_rk.task_id = scheduled_task_webhook_replay_keys.task_id
               AND inner_rk.replay_key = scheduled_task_webhook_replay_keys.replay_key
               AND inner_rk.delivery_id = scheduled_task_webhook_replay_keys.delivery_id
         )
         WHERE rowid IN (
             SELECT MAX(rowid)
             FROM scheduled_task_webhook_replay_keys
             GROUP BY task_id, replay_key, delivery_id
             HAVING COUNT(*) > 1
         )"
    )
    .update()
    .await?;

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
