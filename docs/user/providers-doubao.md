# Doubao

Run the [Doubao CLI](https://www.doubao.com) on your T3 Code server. Doubao is disabled by default.

## Set up Doubao

1. Install the Doubao CLI (`@bytedance/doubao-cli`) on the server machine and sign in with `doubao`.
2. Open **Settings → Providers**, select the environment, enable **Doubao** (set **Binary path** if not on `PATH`), and refresh provider status.

> Note: Provider status does not verify login—if you are signed out, turns fail until you run `doubao` and sign in on the host.

## Models, permissions, and limitations

- **Models**: Reported by the Doubao CLI (refresh provider status after config changes); add allowed IDs under **Custom models** if needed.
- **Permission modes**: Doubao exposes permissions as its session mode; the composer mode is applied within the thread's runtime mode.
- **T3 tools**: Doubao 2.38.4 rejects MCP servers injected over stdio or HTTP, so T3 Code does not inject its MCP tools into Doubao sessions; Doubao's native tools still work.
- **Skills**: Doubao loads its own skills; they do not appear in the composer's `$` menu.
