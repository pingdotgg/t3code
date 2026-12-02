# OpenConnect setup

Configure the Worker, D1 database, Durable Objects, rate-limit bindings, and passkey relying-party origin using the [relay installation guide](../../infra/openconnect/README.md). The [security model](../internals/06_t3-connect.md) describes how clients authenticate environments and which traffic the relay can read.

```dotenv
T3CODE_RELAY_URL=https://relay.example.com
VITE_T3CODE_RELAY_URL=https://relay.example.com
EXPO_PUBLIC_T3CODE_RELAY_URL=https://relay.example.com
```

Deploy `infra/openconnect` with `wrangler deploy` (or `cf deploy`), bind D1 `INDEX_DB`, set Ed25519 signing secrets + `OPENCONNECT_BOOTSTRAP_TOKEN`, and route `relay.<domain>/*` + `*.<envDomain>/*`. Desktop and mobile authenticate through the system browser / `ASWebAuthenticationSession` / Custom Tabs using OAuth 2.1 PKCE and the app variant's custom URL scheme (`t3code-dev://auth/callback`, `t3code-preview://auth/callback`, `t3code://auth/callback`), enabling native OS Passkeys without custom Electron passkey shims.

## Upgrade from .44

Take a consistent SQLite backup for each environment and verify it opens before updating the server. The new server recognizes migration receipts from both the fork and main. Once .45 writes to either migration ledger, rolling back to .44 requires restoring the pre-upgrade backup. This includes an upgrade interrupted before schema migration 125. Writes made after the backup must be reconciled separately.

Pause linking, unlinking, and account deletion during the Worker cutover and let existing requests finish. Apply the D1 migrations through `0002_environment_link_revisions.sql` to the verified deployment database before switching Worker traffic. This table lets D1 reject link operations that arrive after a newer revocation. Requests already running on the old Worker use the previous write protocol.

Verify both identity rate-limit bindings and the new Worker version before upgrading clients and hosts. Upgrade each encrypted client and its hosts together. Verify sign-in, discovery, an encrypted RPC operation, and sign-out for each deployment before resuming normal use.
