# T3 Code Companion

T3 Code Companion adds a thread list to VS Code's Explorer. Pair directly with a T3 Code environment, refresh its thread list, and read transcripts in the editor. Use **Open in T3 Code** from a thread to continue in the web app.

Package the extension from this directory with `npx @vscode/vsce package --no-dependencies`, then choose **Install from VSIX…** from VS Code's Extensions menu.

1. Create a one-time pairing link in **Settings → Sharing & access**. The extension uses the `orchestration:read` scope.
2. Run **T3 Code: Pair Environment** in VS Code and paste the link. Use an HTTPS address or a local loopback address reachable from the extension host.
3. Open **T3 Code Threads** in Explorer. Click a thread to read its transcript or open it in T3 Code.

**T3 Code: Forget Environment** deletes the extension's local session. Revoke the session from T3 Code's **Sharing & access** settings to end its server access.

This companion adapts the direct pairing and shared thread browsing from [the fork's VS Code extension](https://github.com/patroza/t3code/commit/b36d2f4fd8ee484108c19e252dce52ea475ad11e).
