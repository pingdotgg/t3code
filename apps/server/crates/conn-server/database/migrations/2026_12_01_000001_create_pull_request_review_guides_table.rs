use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("pull_request_review_guides", |table| {
            table.id();
            table.string("host");
            table.string("repository");
            table.integer("number").unsigned();
            table.long_text("guide_json");
            table.timestamps();

            table.unique(["host", "repository", "number"]);
        })
        .await
}
