use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("test_logins", |table| {
            table.id();
            table.string("login_id").unique();
            table.string("label");
            table.string("url");
            table.string("username");
            table.text("password");
            table.text("otp_secret").nullable();
            table.string("created_by");
            table.string("created_at_iso");
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("legacy_imports", |table| {
            table.string("source").primary();
            table.big_integer("imported_at_ms");
        })
        .await
}
