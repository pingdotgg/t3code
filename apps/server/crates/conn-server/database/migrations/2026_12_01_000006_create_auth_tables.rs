use laravel::db::AnyTransaction;

#[expect(
    unreachable_pub,
    reason = "laravel::db::migrations! requires pub fn migrate inside its generated private module"
)]
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("auth_sessions", |table| {
            table.string("session_id").primary();
            table.string("token_hash").unique();
            table.string("subject");
            table.long_text("scopes_json");
            table.string("method").default("bearer-access-token");
            table.text("client_label").nullable();
            table.string("client_ip_address").nullable();
            table.text("client_user_agent").nullable();
            table.string("client_device_type").default("unknown");
            table.string("client_os").nullable();
            table.string("client_browser").nullable();
            table.big_integer("issued_at_ms");
            table.big_integer("expires_at_ms");
            table.big_integer("last_connected_at_ms").nullable();
            table.string("runtime_mode_ceiling").nullable();
            table.boolean("peer_link").default(false);
            table.boolean("t3_signed").default(false);

            table.index(["expires_at_ms"]);
            table.index(["subject", "method"]);
        })
        .await?;

    tx.schema()
        .create("pairing_links", |table| {
            table.string("id").primary();
            table.string("code_hash").unique();
            table.long_text("scopes_json");
            table.string("subject");
            table.text("label").nullable();
            table.big_integer("created_at_ms");
            table.big_integer("expires_at_ms");
            table.boolean("t3").default(false);
            table.big_integer("session_ttl_ms").nullable();

            table.index(["expires_at_ms"]);
        })
        .await?;

    tx.schema()
        .create("auth_spent_t3_pairings", |table| {
            table.string("id").primary();
            table.big_integer("expires_at_ms");
        })
        .await?;

    tx.schema()
        .create("auth_meta", |table| {
            table.string("key").primary();
            table.big_integer("int_value").nullable();
        })
        .await
}
