# Avalon Flow: retired phone-signed approvals

The code keeps the earlier name "Kin" in its identifiers (commands, file and folder names, environment variables, tool names), and this document writes them as they are.

Avalon Flow no longer issues phone approval keys, creates pending actions, or runs signed grants. Stored
approval cards are read-only. Code merges still happen in GitHub, not through Avalon Flow. Confirmations
for money, mail, roles, access and connections still use their existing human-controlled paths.

## Compatibility

Old `kin.approvals.*` requests retain their wire shapes and the owner-level routing gate. `listKeys` returns empty
keys and activity so Settings on an older phone can open. The list stream and other requests return
`unavailable` with “Approvals were removed from Avalon Flow. Nothing waits on you here.”
`kin.levels.raise` also refuses. The existing reads and lowering of levels keep their gates.

The old web address opens Avalon Flow Settings. Tapping a saved approval notification on a current phone
opens the named company's Chats after the usual link checks. Approval topics settle without reading
the old action tables.

The approval tables stay during the compatibility window. A later migration can remove them only
after the host's minimum phone app is raised past the first build without approvals; web and the
desktop app always match the host. Device sign-in and its proof keys are separate and stay; see [Avalon Flow's sign-in rules](../auth.md).

## 10. GitHub: the bot app, the owner's review, rulesets

Avalon Flow watches GitHub with the owner's login, connected from the phone at Settings → Connections → GitHub (`gh auth login` by device code, then `gh auth setup-git`, as the server's OS user). Owner-only turns that have read no outside text get a shell; `kin_github_review`, `kin_github_watch` and `kin_github_link` show only while that login is connected; the watch polls the owner's repos and wakes the lead on an `/avalon` comment (triggers spec). Signing out stops all of it.

Agents write as Avalon Flow's GitHub App when Settings holds one (`appStore.ts`), made there or adopted once from the host's `KIN_GITHUB_APP_ID`; a Disconnect marks that id taken so a restart doesn't adopt it again (`KinGitHubApp.ts`). The server keeps the key and mints one-hour installation tokens without administration, secrets, members, hooks or organization permissions, so a token can't change who has access; it writes them, with the bot's identity, to files the agent shell's `gh`, `git` and credential helper read (`ghSign.ts`). Repos without an installation fall through to the owner's login. `kin-as-owner <command>` runs one command as the owner, and the server records each run (agent, repo, command with secrets stripped) for Connections. Avalon Flow's own posts (reviews, reactions, memory PRs) use the App where installed and the owner otherwise.

Avalon Flow never merges code or approves. The shell's `gh` refuses merging, approving and settings changes under either identity; under the owner that refusal is the only wall, since the shell runs as the server's OS user. Branch protection is whatever the owner sets on GitHub; Avalon Flow doesn't apply or check rulesets. Avalon Flow's own memory repo is the exception (triggers spec, memory repo guard rails). Comments and PR bodies carry the agent's signature line.

The App's webhook exists only as a reason to look sooner: Avalon Flow points it at its public address with a secret it makes and keeps beside the App's key, verifies each delivery's signature before reading it, and queues a look at the one thread it names (`appHook.ts`, `hookHttp.ts`). A delivery carries no authority and none of its text is kept or shown; the look reads GitHub as the poll does and claims the same keys, so a lost, late or repeated delivery changes nothing the poll wouldn't. Setting the hook needs no new permission. The owner's merge token, `RequestAction` handlers, `scripts/kin-github-app.ts` and `scripts/kin-rulesets.ts` stay removed.

## Audit

`kin.audit.list` and `kin.audit.verify` remain owner-level reads. `kin_audit` is append-only, with a
separate hash chain per organization. Checking the chain can detect edits and missing rows in the
middle; without an outside anchor it cannot prove that the tail was not truncated or the chain
was not recomputed by someone with database write access. The implementation lives in
[Audit.ts](../../../apps/server/src/kin/audit/Audit.ts).
