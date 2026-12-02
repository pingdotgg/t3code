# Avalon Flow's sign-in rules

The code keeps the earlier name "Kin" in its identifiers (commands, file and folder names, environment variables, tool names), and this document writes them as they are.

What Avalon Flow changes in [environment authentication](../internals/04_environment-auth.md) and [T3 Connect](../internals/06_t3-connect.md). Read it with them before changing auth on an Avalon Flow host.

## Two scopes

- **`kin:chat`** is a teammate's session: it reaches Avalon Flow's chats and nothing of the coding app. An invite grants it alone. A session holding only `kin:chat` may call Avalon Flow's `kin.*` methods plus a short allowlist it needs to connect and to send files on Avalon Flow messages (`chatOnlyMayCall` in [chatOnlyConfig.ts](../../apps/server/src/auth/chatOnlyConfig.ts)), and connects with a config snapshot built from constants (`chatOnlyServerConfig`). Every other method is refused.
- **A standard session holds `kin:chat` implicitly.** `sessionGrantsScope` in [auth.ts](../../packages/contracts/src/auth.ts) grants it to any session holding all of `AuthStandardClientScopes`, so the owner's paired devices reach Avalon Flow without a new grant.
- **`kin:tasks`** is a person's coding-agent key. Only Avalon Flow's tasks endpoint accepts it ([audience.ts](../../apps/server/src/kin/tasksKey/audience.ts)); pairing never grants it (`AuthGrantScope` leaves it out).
- Older clients don't know either scope, so a refusal for one names `orchestration:read` (`authScopeRequiredResponse`).
- The server calls a session chat-only when every scope it holds is `kin:chat` (`isChatOnly`); the clients' `sessionIsChatOnly` says chat-only for `kin:chat` without `orchestration:read`. They differ only for a session holding `kin:chat` and some other scope, which nothing grants today.

## Revoking and blocking a device

With Avalon Flow on, `SessionHooks` ([sessionHooks.ts](../../apps/server/src/kin/auth/sessionHooks.ts), implemented in [ProofKeySessions.ts](../../apps/server/src/kin/auth/ProofKeySessions.ts)) changes T3's rules:

- **The host CLI's revoke ends only the session.** T3 Code revokes a key-bound session's key with it; on an Avalon Flow host a revoke with no caller, or from the `cli` session, signs out that session and leaves the device's key trusted (`revokesSessionOnly`).
- **A revoked key stays blocked.** An individual revoke that ended an active session, or "sign out other devices", blocks that proof key: a fresh exchange with it, a cloud re-mint included, is refused (`checkExchange`) until the owner re-pairs it with `t3 auth pairing create --repair-proof-key`.

These rules apply to session proof keys. The separate keys used for [phone-signed approvals](./specs/approvals.md) were retired.
