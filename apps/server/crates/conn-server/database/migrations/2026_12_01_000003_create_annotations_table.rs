use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("annotations", |table| {
            table.id();
            table.string("project_id");
            table.string("annotation_id");
            table.big_integer("number");
            table.big_integer("revision");
            table.string("status");
            table.text("comment");
            table.text("summary").nullable();
            table.boolean("question").default(false);
            table.boolean("has_screenshot").default(false);
            table.string("created_at_iso");
            table.string("claimed_at_iso").nullable();
            table.string("completed_at_iso").nullable();
            table.long_text("payload_json");
            table.timestamps();

            table.unique(["project_id", "annotation_id"]);
            table.unique(["project_id", "number"]);
            table.index(["project_id", "status", "number"]);
        })
        .await?;

    tx.schema()
        .create("annotation_project_sequences", |table| {
            table.string("project_id").primary();
            table.big_integer("last_number").default(0);
            table.big_integer("revision").default(0);
        })
        .await?;

    tx.schema()
        .create("annotation_tombstones", |table| {
            table.id();
            table.string("project_id");
            table.string("annotation_id");

            table.unique(["project_id", "annotation_id"]);
            table.index(["project_id", "id"]);
        })
        .await
}
