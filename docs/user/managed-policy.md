# Managed policy

A managed policy lets an administrator set defaults, lock settings, and restrict capabilities (such as maximum permission mode, allowed providers, or remote access) for every user on a machine. The T3 Code server enforces the policy for all connected clients (desktop, web, and mobile).

## Roll out a policy

1. Author a JSON policy (see [Write a policy](#write-a-policy)). Do **not** include secrets—all local users can read the policy.
2. Validate it: `t3 policy check policy.json`.
3. Deploy via MDM/GPO or a file to [one supported location](#where-the-policy-goes).
4. Policy `settings`, `clientSettings`, and `ui` changes reload live on running servers and broadcast to connected clients. Restart T3 Code when changing startup-only `limits` (such as `clients`, `connect`, `providers`, or `telemetry`) or OS-native MDM profiles.
5. On unmanaged hosts with no OS policy installed, set `T3CODE_POLICY_URL` (`https://` required) and optional `T3CODE_POLICY_TOKEN` to poll a remote policy endpoint with ETag caching. An installed OS policy always takes precedence over `T3CODE_POLICY_URL`. A 404 from the endpoint means no policy. If the endpoint cannot be reached when T3 Code starts, it starts unmanaged and applies the policy as soon as the endpoint answers. Once a policy applies, an outage keeps it.
6. Verify with `t3 policy show`.

## Write a policy

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "supportUrl": "https://it.example.com/t3",
  "settings": {
    "defaultRuntimeMode": { "value": "approval-required", "locked": false },
    "enableAgentBrowserAccess": { "value": false, "locked": true }
  },
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop", "local-browser"],
    "telemetry": false
  }
}
```

`schemaVersion` and `organization` are required. Locked controls display your organization name and optional `supportUrl` in Settings.

## Where the policy goes

Use **one** source per machine (having both a native policy and a policy file prevents T3 Code from starting):

| OS          | Native policy                                                                     | Policy file (admin-writable only)                 |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------------------- |
| **macOS**   | Device configuration profile for `com.t3tools.t3code`                             | `/Library/Application Support/T3Code/policy.json` |
| **Windows** | GPO template or `Policy` (`REG_SZ`) under `HKLM\SOFTWARE\Policies\T3Tools\T3Code` | `C:\Program Files\T3Code\policy.json`             |
| **Linux**   | —                                                                                 | `/etc/t3code/policy.json`                         |

- **macOS profile**: Generate `macos/t3code.mobileconfig` with `t3 policy templates <dir> --policy policy.json` (or `plutil -convert xml1 -o com.t3tools.t3code.plist policy.json`). Deploy as a single device profile (profiles cannot represent `null`; use a policy file if needed).
- **Windows GPO**: Generate `windows/t3code.admx` and `windows/en-US/t3code.adml` with `t3 policy templates <dir>`, import into `PolicyDefinitions`/Intune under **Computer Configuration → Administrative Templates → T3 Code**, set **Organization**, run `gpupdate /target:computer /force`, and restart T3 Code.
- **Windows registry**: Set `Policy` (`REG_SZ`) to single-line JSON (do not mix with GPO template values).

## Check what the server loaded

Run `t3 policy show` as the user running T3 Code to inspect the installed policy, fingerprint, and whether the running server has loaded it. After any policy change or removal, restart the desktop app or run `t3 service restart`. Removing a policy restores the user's own saved settings.

> Note: T3 Code **refuses to start** if a policy is unreadable, invalid, uses unknown keys from a newer version, or conflicts with another policy source. Always validate with `t3 policy check` and upgrade T3 Code before deploying newer keys.

## Settings

Run `t3 policy settings` to list every manageable path from `settings.json` and its default.

- `"locked": false` sets a default (users can override).
- `"locked": true` enforces the value across Settings and project overrides.

Set `defaultTheme` to start every web and desktop client on one theme, such as a built-in theme or a published [environment theme](appearance.md#environment-themes) like `plana`. Each client adopts it once, and users can then pick their own theme. An organization admin sets this with **Default theme** under **Edit company policy** in Settings, and a new organization's policy locks `defaultTheme` to `plana`.

Locking `linkedEnvironmentsEnabled` to `false` also disables existing links. T3 Code stops reading, waiting on, or interrupting threads through those links and stops checking whether linked machines are reachable. You can still unlink and revoke access. Saved links work again after removing the policy and restarting T3 Code if the links are still valid and linked environments are enabled.

Key constraints:

- Lock `worktreeCleanup` together with `storageCleanup` worktree rules.
- `observability` (OTLP endpoints) cannot be managed by policy.
- Manage `idleCompaction` (not legacy `compactIdleThreads`).
- Lock `providerInstances.<id>` as a whole, or pin per-driver fields under [`limits.providers.instances`](#providers).

### App pages

App pages show an MCP server's apps at the top of the sidebar, outside any thread. Add the server under `mcpServers` and name it in `mcpAppPages.server`. Write the entry in the form `settings.json` stores it, and put the token in an environment variable the header names, never in the policy:

```json
{
  "settings": {
    "mcpServers.executor": {
      "value": {
        "enabled": true,
        "transport": {
          "type": "http",
          "url": "https://executor.example.com/mcp",
          "headers": [
            {
              "name": "Authorization",
              "value": "Bearer ${T3CODE_WORKSPACE_MCP_TOKEN}",
              "sensitive": false
            }
          ]
        }
      },
      "locked": true
    },
    "mcpAppPages.server": { "value": "executor", "locked": true },
    "mcpAppPages.hidden": { "value": ["inbox"], "locked": true }
  }
}
```

- Agents get the same server. Its `enabled` field decides only whether agent sessions use it; pages show either way.
- `mcpAppPages.hidden` lists app ids, the part of a tool name before the first `.`. A hidden app's pages cannot be opened, and its tools cannot be called from a page. Users hide apps themselves with **Manage apps** in the sidebar; lock the path to decide for them.
- Leave `mcpAppPages.server` empty to turn app pages off.

## Limits

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop"],
    "connect": false,
    "webhookTasks": false,
    "browserCookieImport": false,
    "previewTunnel": false,
    "worktreeLayoutCommands": false,
    "telemetry": false,
    "providers": {
      "allowedDrivers": ["claudeAgent", "codex"],
      "instances": {
        "claudeAgent": {
          "locked": true,
          "environment": [{ "name": "CLAUDE_CODE_USE_BEDROCK", "value": "1" }]
        }
      }
    },
    "updates": { "mode": "auto", "feedUrl": "https://updates.example.com/t3code/" }
  }
}
```

### Permission modes

`maxRuntimeMode` caps all threads (`approval-required`, `auto-accept-edits`, `auto`, or `full-access`). Threads above the cap cannot run until lowered.

When `maxRuntimeMode` is set, users cannot modify provider launch settings (`binaryPath`, `launchArgs`, config home, or env vars)—pin required values (including absolute `binaryPath`s so user `PATH` entries can't shadow them) in `providers.instances`. Leave `acpRegistry` out of `allowedDrivers` if you don't want users adding arbitrary ACP Registry agents.

### Clients and T3 Connect

`clients` allows any subset of `desktop`, `local-browser`, and `remote` (keep `desktop` on desktop machines).

- Omitting `remote` restricts the server to loopback, revokes paired devices, disables LAN/Tailscale Serve/T3 Connect, and refuses startup if a Tailscale Serve route still forwards to T3 Code (or if a legacy service has LAN enabled—run `t3 up --no-lan`).
- Set `"connect": false` to disable T3 Connect while allowing LAN/Tailscale remote access.

### Other capabilities

- `webhookTasks: false`: Disables scheduled-task and workflow webhooks.
- `browserCookieImport: false`: Disables importing cookies from other browsers.
- `previewTunnel: false`: Disables remote `localhost` tunneling and port forwarding (streams tabs instead).
- `worktreeLayoutCommands: false`: Disables `t3.json` `worktreeLayout` `create`/`remove` commands.
- `telemetry: false`: Disables product usage data and relay tracing for the server, desktop app, and server-opened browsers (does not control `app.t3.codes` or mobile).

### Providers

- `providers.allowedDrivers`: Whitelist of driver IDs (`codex`, `claudeAgent`, `cursor` (Grok Build), `opencode`, `antigravity`, `fx`, `kiro`, `pi`, `muse`, `acpRegistry`).
- `providers.instances`: Sets or locks (`"locked": true`) fields across all instances of a driver (e.g., Bedrock/gateway env vars, `binaryPath`, `launchArgs`, and Antigravity's `authMethod`, `gcpProject`, and `gcpLocation`). Locking `codex` (or using `maxRuntimeMode`) disables ChatGPT-managed Codex; locking `opencode` disables external `serverUrl`. Locking Antigravity to `agent-platform` with a project and location uses Application Default Credentials and ignores a saved API key until the lock is removed.
- Locked Claude env vars also override `env` in Claude's user and project `settings.json` files, so a project cannot redirect a pinned `ANTHROPIC_BASE_URL`. Unlocked ones are defaults that those files can still replace.

### Updates

- `mode`: `"auto"` or `"off"` (when updates are managed externally).
- `feedUrl`: Custom update mirror matching GitHub Release layout (`latest*.yml` and installers at root; `t3-*` archives and `SHA256SUMS` under `v<version>/`).
- `allowNightly: false`: Disables the nightly channel.

## Simplify the interface

A top-level `ui` block hides parts of the web and desktop interface that your users do not need. It is not a restriction: agents, MCP tools, and scheduled tasks keep every capability, and a user can still ask an agent to do a hidden task. Use `limits` for anything that must be enforced.

```json
{
  "ui": {
    "hidden": ["git", "dev"],
    "settingsSections": ["/settings/general", "/settings/appearance"],
    "hiddenSettings": ["chatWidth"],
    "appName": "Example Assistant"
  }
}
```

- `hidden`: Any of `git` (branch, worktree, and pull request controls), `dev` (terminal, side panels, developer commands), `modelPicker`, `accessControls` (the permission mode picker), `workspaceDetails` (the thread details card), `projectFilter` (the sidebar's project filter, also in a thread's menu), and `settledShelf` (the sidebar's Settled shelf; settled threads stay in search). Hidden surfaces also lose their keyboard shortcuts and command palette entries.
- `settingsSections`: Only these Settings pages are shown; any other Settings link opens the first one.
- `hiddenSettings`: Settings keys whose rows disappear from Settings and its search, such as `chatWidth`. Hiding does not change the value; lock the setting too if users must not change it some other way. Only settings that **Edit company policy** offers can be hidden.
- `shell`: `"plana"` marks a policy written for Plana; `"default"` is used when `shell` is left out. The shell hides and presets nothing by itself: list surfaces under `hidden` and defaults under `clientSettings`.
- `appName`: Replaces "T3 Code" in the window title, at the top of the sidebar, and on the welcome page.
- `logoUrl`: An `https://` image used as the favicon and at the top of the sidebar instead of the name.
- `darkLogoUrl`: Optional `https://` logo shown in dark mode and on dark stage backdrops instead of `logoUrl`.
- `monochromeLogo`: Set `true` for a single dark monochrome `logoUrl` (when `darkLogoUrl` is omitted) so dark mode inverts it cleanly for contrast.

## Client settings

A top-level `clientSettings` map sets defaults or locks browser/client preferences (such as `language`, `toolCallVisibility`, or `sidebarThreadSortOrder`) using the same `{ "value": ..., "locked": true | false }` shape as `settings`. Locked values override local user preferences while the policy is active; removing the policy restores the user's saved preferences.

A new Plana organization gets a starting policy the first time its policy is read. It selects the `plana` shell, names the app Plana with Plana's monochrome logo (`appName`, `logoUrl`, `monochromeLogo`), hides all seven `ui.hidden` surfaces, locks `defaultTheme` to the published `plana` theme, turns off agent update checks (`enableProviderUpdateChecks`, so the sidebar offers no agent updates), and sets these defaults: Swedish, compact tool calls (`toolCallVisibility`: `"zen"`), Plana's interface font (`fontFamilySans`: `"Instrument Sans Variable"`), and sidebar rows that show only each conversation's title and status (`sidebarRowLayout`). They are ordinary policy entries, so an admin changes or removes them like any other. The Plana dashboard also shows the starting policy before anyone signs in, until the signed-in organization's own policy arrives.

## Trace agents to Braintrust

Claude and Codex export OpenTelemetry traces themselves, so tracing is a [provider pin](#providers): pin the exporter settings in the policy and keep the API key out of it. The same pins can carry a system prompt through `launchArgs` (`--append-system-prompt` for Claude, `developer_instructions` for Codex).

```json
{
  "limits": {
    "providers": {
      "instances": {
        "claudeAgent": {
          "locked": true,
          "environment": [
            { "name": "CLAUDE_CODE_ENABLE_TELEMETRY", "value": "1" },
            { "name": "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA", "value": "1" },
            { "name": "OTEL_TRACES_EXPORTER", "value": "otlp" },
            { "name": "OTEL_METRICS_EXPORTER", "value": "none" },
            { "name": "OTEL_LOGS_EXPORTER", "value": "none" },
            { "name": "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", "value": "http/protobuf" },
            {
              "name": "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
              "value": "https://api.braintrust.dev/otel/v1/traces"
            }
          ],
          "launchArgs": "--settings '{\"otelHeadersHelper\":\"/usr/local/bin/braintrust-otel-headers project_name:plana-development\"}' --append-system-prompt 'You are a property analyst working for Plana.'"
        },
        "codex": {
          "locked": true,
          "launchArgs": "-c 'otel.exporter=\"none\"' -c 'otel.metrics_exporter=\"none\"' -c 'otel.trace_exporter={otlp-http={endpoint=\"https://api.braintrust.dev/otel/v1/traces\",protocol=\"binary\",headers={\"x-bt-parent\"=\"project_name:plana-development\"}}}' -c 'otel.headers_helper=\"/usr/local/bin/braintrust-otel-headers\"' -c 'developer_instructions=\"You are a property analyst working for Plana.\"'"
        }
      }
    }
  }
}
```

The key reaches Braintrust only through a headers helper, a script both agents run to get their export headers. Set `BRAINTRUST_API_KEY` in the host or sandbox environment that runs T3 Code, and install this script at the pinned path, readable and executable by the user running T3 Code:

```sh
#!/bin/sh
# Claude passes the Braintrust parent as an argument; Codex sends it as a fixed header.
if [ -n "$1" ]; then
  printf '{"Authorization":"Bearer %s","x-bt-parent":"%s"}' "$BRAINTRUST_API_KEY" "$1"
else
  printf '{"Authorization":"Bearer %s"}' "$BRAINTRUST_API_KEY"
fi
```

Don't put the key in `OTEL_EXPORTER_OTLP_HEADERS` or `OTEL_EXPORTER_OTLP_TRACES_HEADERS` on the host. Every program that reads those variables sends them to its own collector, T3 Code's own telemetry included. A helper's headers go to every OTLP exporter of that agent, so the pins above turn off the agents' other OTLP exporters.

On the EU data plane, use `https://api-eu.braintrust.dev/otel/v1/traces`. Spans leave out prompts and tool content by default. To include them, also pin `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_TOOL_DETAILS`, or `OTEL_LOG_TOOL_CONTENT` (Claude) or `otel.log_user_prompt=true` (Codex). Locking `codex` disables ChatGPT-managed Codex. Other providers get neither tracing nor the pinned prompt.

## What a policy does not cover

- **Provider CLIs**: Restrict underlying CLIs with their own managed settings (e.g., Claude Code managed settings).
- **WSL**: Managed Windows desktop disables its WSL environment; a server started manually inside WSL reads `/etc/t3code/policy.json` in that distro.
- **Local admins / port forwarding**: Administrators can modify policies or T3 Code binaries, and users can still port-forward loopback sockets with external tools. Use OS/MDM controls for binary integrity and network isolation.
