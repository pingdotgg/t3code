# Muse Code

Run [Muse Code](https://dev.meta.ai/docs/muse-code) on your T3 Code server. Muse Code is disabled by default.

## Set up Muse Code

1. Install Muse Code on the server machine.
2. Open **Settings → Providers**, select the environment, enable **Muse Code** (set **Command** if not on `PATH`), and refresh provider status.
3. Click **Sign in** and approve the code on Meta's page. Signing in replaces a key saved with `muse auth set`. To sign out or remove the key, run `muse logout` on the server. If this provider has its own `XDG_CONFIG_HOME` or `HOME`, set it first.

> Note: On macOS, Muse keeps its login in the Keychain, which T3 Code never opens. Provider status relies on Muse's `auth.json` to say that a login is saved there.

- **API key**: T3 Code ignores inherited server `META_API_KEY`. To bill an instance via API key instead of `muse login`, add `META_API_KEY` in that instance's **Environment variables** (overrides the saved login).
- **Multiple instances**: Instances on the same host share `muse login` unless given their own `META_API_KEY` or credential folder (`XDG_CONFIG_HOME`, or `HOME` when that is not set). Muse 1.5.5 ignores `MUSE_AUTH_PATH`.
- **Updates**: In-app updates work when T3 Code recognizes the Muse launcher; otherwise update Muse on the host manually.

## Models, permissions, and limitations

- **Models**: Reported by Muse on the host (refresh provider status after config changes). If a listed model fails with an access error, pick another or add an allowed ID under **Custom models**.
- **Permission modes**: **Supervised** asks before commands and edits; **Auto** uses Muse's own reviewer; **Full access** runs without approval prompts. **Auto-accept edits** is unavailable.
- **Skills**: Muse loads its own skills (`muse skills` on the host); they do not appear in the composer's `$` menu.
- **Forks & rewind**: Forking starts a new session with copied conversation context; conversation rewind is not supported.
- **T3 tools**: Muse can use T3 Code's MCP tools when reachable (turns continue without them if unavailable).
