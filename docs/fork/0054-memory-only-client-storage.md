# 0054: The desktop app can keep client data in memory only

- PR: [TrogonStack/t3code#304](https://github.com/TrogonStack/t3code/pull/304)
- Status: active

## What you can do now

- Turn on memory-only client storage in Connections. The desktop app restarts without a local
  backend, and chat caches, connection credentials, and sign-in tokens stay in memory instead of
  on the machine.
- Keep your drafts anyway: they save on the connected server, and the app refuses to switch modes
  while a server draft is still unsaved.
- Switch back without losing your existing local profile.

## Why

Some machines should not hold chat history or connection credentials on disk. Upstream has no
setting for that; the desktop client always persists both locally.

## Upstream considerations

Not proposed upstream. It touches desktop IPC, the root layout, and server drafts, so a sync that
reshapes desktop storage channels or the web root route needs to keep the storage gate wrapping
every top-level surface, including pop-out windows.
