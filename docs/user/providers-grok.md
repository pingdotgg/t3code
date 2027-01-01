# Grok Build

Install Node.js 22.13+ on the host. In **Settings → Providers → Grok Build** sign in with a paid plan or choose **Use API key**. Switching accounts or signing out stops running threads. A configured key overrides browser login.

Existing Cursor SDK settings and threads carry over. The provider ID remains `cursor` and uses `CURSOR_API_KEY`. Retired Grok ACP threads stay readable. Sign in again to continue in a fresh session.

## Capabilities and limits

Text can steer a turn. Attachments or mode changes restart it. Full access disables the sandbox. Windows has no filesystem sandbox. Auto-accept edits can't start there.

## Sandbox blocked on Ubuntu

Ubuntu 23.10 and later use AppArmor to block the sandbox that restricted modes need, so turns fail with "Grok Build could not start its command sandbox on this host". Allow it once on the machine that runs T3 Code:

1. Save this as `/etc/apparmor.d/t3-cursor-sandbox`:

   ```text
   abi <abi/4.0>,
   include <tunables/global>

   profile t3-cursor-sandbox /**/node_modules/@cursor/sdk-linux-*/bin/cursorsandbox flags=(unconfined) {
     userns,
   }
   ```

2. Load it: `sudo apparmor_parser -r /etc/apparmor.d/t3-cursor-sandbox`
3. Restart T3 Code. Until then, turns keep failing.

The profile keeps working after T3 Code updates and leaves Ubuntu's restriction on for other programs. It matches by path, so any program saved at a matching path is allowed too.

## MCP servers and plugins

The SDK loads MCP servers and plugins from `~/.cursor/mcp.json`, `~/.cursor/plugins`, and (in **Full access** only) the project's `.cursor/mcp.json`.

Grok Build sign-in in T3 Code does not need a CLI. Only an OAuth MCP server needs one extra step: install the [Cursor Agent CLI](https://cursor.com/install), add the server to an `mcp.json` above, then log in from the project root before starting a session. `<server>` is the server's name in `mcp.json`:

```bash
agent mcp login <server>
```

The Grok CLI also installs a command named `agent`, which has no `mcp login`. If both are installed, run `which -a agent` and call the Cursor Agent CLI by its full path (the installer puts it in `~/.local/bin`), for example `~/.local/bin/agent mcp login <server>`.

A session connects to its MCP servers once and reuses those connections on later messages. Edits to `mcp.json` apply on the next message. After adding or changing skills, plugins, or MCP logins, run **Restart agent session** from the command palette. Do the same to retry an MCP server that failed to connect or to load tools a server added during the session.
