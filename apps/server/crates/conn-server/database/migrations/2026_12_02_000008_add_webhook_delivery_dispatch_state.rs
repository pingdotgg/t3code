use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    // Track whether an `'accepted'` webhook delivery is still awaiting runner dispatch
    // (`'pending'`) versus already handed to the runner (`'started'`) or settled (`'failed'` /
    // `'settled'`). Existing rows default to `'started'` so upgrading or importing legacy rows
    // never touches historical deliveries or their 7-day replay keys on boot.
    laravel::db::query!(
        tx,
        "ALTER TABLE scheduled_task_webhook_deliveries \
         ADD COLUMN dispatch_state TEXT NOT NULL DEFAULT 'started'"
    )
    .statement()
    .await?;

    Ok(())
}
