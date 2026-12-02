use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("secret_requests", |table| {
            table.id();
            table.string("reference").unique();
            table.string("project_id");
            table.text("value");
            table.big_integer("saved_at_ms");
            table.big_integer("expires_at_ms");
            table.boolean("spent").default(false);
            table.timestamps();

            table.index(["expires_at_ms"]);
        })
        .await
}
