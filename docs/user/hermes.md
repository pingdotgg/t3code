# Import an offline Hermes snapshot

Use the OCEV source checkout with dependencies installed and Node 24.12 or later.
This local command creates new profiles in an existing OCEV database with the Hermes archive migration.
It never starts a provider, restores a live session, or installs tools.

## Prepare the snapshots

1. Stop Hermes and copy its entire [agent home](https://hermesagent.com/docs/user-guide/profiles)
   to a private directory. Include named agents under `profiles/`. Use consistent, checkpointed
   SQLite snapshots. Never discard a WAL to make a snapshot pass validation.
2. Stop OCEV. Make a verified backup and rehearse on an offline copy of its database outside
   the Hermes directory. Avoid linked files and directories. Keep both directories private and
   unchanged throughout the import.
3. Review and redact the copied files before including content. The filter skips common credential
   patterns and email addresses but cannot identify every secret or sensitive detail. The target
   and its backups contain readable content.

## Preview and apply

Run from the repository root, replacing the two example paths.

```sh
node apps/server/src/hermes/import.ts --home ./snapshot/hermes --database ./offline/statev2.sqlite
```

The default preview reports profile names, model identifiers, archive counts and conflicts.
It reads [model settings](https://hermesagent.com/docs/user-guide/configuration) and archives
only [MCP names](https://hermesagent.com/docs/user-guide/features/mcp) and
[skill directory names](https://hermesagent.com/docs/user-guide/features/skills).
Reauthenticate and review permissions before setting up any integrations separately.

Add `--include-content` to preview the following additional data.

- [Memory files](https://hermesagent.com/docs/user-guide/features/memory) become deduplicated
  notes with source references. Memory stays disabled until enabled in the profile.
- `SOUL.md` is archived for review. It does not become active instructions.
- [SQLite session records](https://github.com/NousResearch/hermes-agent/blob/main/persistence/sqlite/_schema_ddl.py)
  contribute session titles, project folder names, active user and assistant text, and marked
  summaries. Tool output, hidden reasoning and structured message payloads are excluded.
- [Scheduled jobs](https://hermesagent.com/docs/user-guide/features/cron) contribute names and
  last status only. No schedule is recreated.

Review `skipped` counts and resolve conflicts before applying. Repeat the exact preview command
with `--apply` and its `review` value. A metadata-only import cannot be upgraded in place.

```sh
node apps/server/src/hermes/import.ts --home ./snapshot/hermes --database ./offline/statev2.sqlite --include-content
node apps/server/src/hermes/import.ts --home ./snapshot/hermes --database ./offline/statev2.sqlite --include-content --apply REVIEW_VALUE
```

Apply creates a sibling `.pre-hermes-*.sqlite` snapshot and writes all profiles in one transaction.
An existing name or import ID blocks the batch. The archive is available for offline inspection in
`hermes_archive`, scoped by `profile_id`. In Settings, edit the imported profile and open
**Hermes archive** to browse conversations or review imported tool names. The archive is
read-only and separate from live threads. An archived profile must be restored before viewing it.
Access requires all three environment grants for access administration, maintenance and
conversation reading. These permissions apply to the whole environment. A client with all
three can browse every active imported profile there. A profile is not a separate account.
The viewer does not show raw instructions, job details, project paths or credential data.
Check the profile count and settings before using the result. For rollback, with OCEV stopped,
preserve the failed database and its sidecars together and restore a verified snapshot to a clean
location.

The importer accepts up to 128 agent homes including the root, 5,000 sessions per home, 50,000
records and 16 MiB of combined content. Text input files are limited to 512 KiB each. Oversized
entries and suspicious text are skipped. Incompatible schemas and unsafe paths stop the import.
