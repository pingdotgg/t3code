# Managed policy

A managed policy lets an administrator set defaults, lock settings, and restrict capabilities (such as maximum permission mode, allowed providers, or remote access) for every user on a machine. The T3 Code server enforces the policy for all connected clients (desktop, web, and mobile).

## Roll out a policy

1. Author a JSON policy (see [Write a policy](#write-a-policy)). Do **not** include secrets—all local users can read the policy.
2. Validate it: `t3 policy check policy.json`.
3. Deploy via MDM/GPO or a file to [one supported location](#where-the-policy-goes).
4. Restart T3 Code on the machine (policies load at startup only).
5. Verify with `t3 policy show`.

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

Locking `linkedEnvironmentsEnabled` to `false` also disables existing links. T3 Code stops reading, waiting on, or interrupting threads through those links and stops checking whether linked machines are reachable. You can still unlink and revoke access. Saved links work again after removing the policy and restarting T3 Code if the links are still valid and linked environments are enabled.

Key constraints:

- Lock `worktreeCleanup` together with `storageCleanup` worktree rules.
- `observability` (OTLP endpoints) cannot be managed by policy.
- Manage `idleCompaction` (not legacy `compactIdleThreads`).
- Lock `providerInstances.<id>` as a whole, or pin per-driver fields under [`limits.providers.instances`](#providers).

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

### Sign-in through your identity gateway

`proxySignIn` lets a headless server trust the identity gateway in front of it (AWS Application Load Balancer, Cloudflare Access, or Google Cloud IAP). The gateway signs each person in; the server checks the gateway's signed assertion and gives each assigned person a session bound to their device.

> T3 Code's apps cannot sign in through a gateway yet. Until an app release adds it, keep `mode` at `optional`: `required` leaves no way in for today's apps.

```json
{
  "schemaVersion": 1,
  "organization": "Example Engineering",
  "limits": {
    "clients": ["remote"],
    "proxySignIn": {
      "mode": "optional",
      "publicOrigin": "https://box.example.com",
      "provider": {
        "kind": "aws-alb",
        "albArn": "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/example/0123456789abcdef",
        "issuer": "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example",
        "clientId": "exampleclient"
      },
      "assignments": [{ "sub": "00000000-0000-4000-8000-000000000001", "grant": "standard" }]
    }
  }
}
```

- `mode`: `optional` adds sign-in beside pairing and T3 Connect. `required` accepts only sessions issued this way, on every address the server answers.
- `publicOrigin`: The one HTTPS address people reach this machine at through the gateway. No path, port 443 left out.
- `provider`: `aws-alb` (`albArn`, `issuer`, `clientId`), `cloudflare-access` (`teamDomain`, `audience`), or `google-iap` (`audience`). No client secret, password, or signing key goes on the machine.
- `assignments`: Who may use this machine, by the provider's subject (`sub`), matched exactly and case-sensitively. Never an email or a display name. `grant` is `standard` (what a paired device gets) or a list of scopes.

Everyone assigned to a machine shares its files, provider accounts, and running processes. Give people separate machines when they need to be kept apart.

A session lasts up to five minutes at a time and renews while the gateway still signs the same person in, for up to twelve hours. After that, or after you revoke it in **Settings → Sharing & access** or with `t3 auth session revoke`, the person signs in again. In `required` mode that command needs the server stopped first, as below. Removing an assignment ends that person's sessions on the next restart.

`required` mode:

- Runs only on a headless server (`t3 serve` or the background service). The desktop app and `t3` with a browser refuse to start.
- Turns off pairing links, T3 Connect, guest links, webhook tasks, outside-agent sign-in, and tokens from `t3 auth session issue`. On the next start it revokes every session and pairing link that did not come through sign-in.
- Stops `t3` commands that talk to the running server. To recover, stop the service, fix the policy, and start it again.

Restrict network access to the gateway and have it replace any identity and forwarded-origin headers a client sends. Run `t3 policy check <file>` on a policy file before deploying it, and `t3 policy show` to see what is in effect.

A standalone host without a policy file can keep the same `proxySignIn` object in its own JSON file and name it in `T3CODE_PROXY_CONFIG`. Setting it in both places stops startup. That file is not a policy file, so `t3 policy check` does not read it: validate it with `T3CODE_PROXY_CONFIG=<file> t3 policy show`.

### Other capabilities

- `webhookTasks: false`: Disables scheduled-task and workflow webhooks.
- `browserCookieImport: false`: Disables importing cookies from other browsers.
- `previewTunnel: false`: Disables remote `localhost` tunneling and port forwarding (streams tabs instead).
- `worktreeLayoutCommands: false`: Disables `t3.json` `worktreeLayout` `create`/`remove` commands.
- `telemetry: false`: Disables product usage data and relay tracing for the server, desktop app, and server-opened browsers (does not control `app.t3.codes` or mobile).

### Providers

- `providers.allowedDrivers`: Whitelist of driver IDs (`codex`, `claudeAgent`, `cursor` (Grok Build), `opencode`, `antigravity`, `fx`, `kiro`, `pi`, `muse`, `acpRegistry`).
- `providers.instances`: Sets or locks (`"locked": true`) fields across all instances of a driver (e.g., Bedrock/gateway env vars, `binaryPath`, `launchArgs`). Locking `codex` (or using `maxRuntimeMode`) disables ChatGPT-managed Codex; locking `opencode` disables external `serverUrl`.

### Updates

- `mode`: `"auto"` or `"off"` (when updates are managed externally).
- `feedUrl`: Custom update mirror matching GitHub Release layout (`latest*.yml` and installers at root; `t3-*` archives and `SHA256SUMS` under `v<version>/`).
- `allowNightly: false`: Disables the nightly channel.

## What a policy does not cover

- **Provider CLIs**: Restrict underlying CLIs with their own managed settings (e.g., Claude Code managed settings).
- **WSL**: Managed Windows desktop disables its WSL environment; a server started manually inside WSL reads `/etc/t3code/policy.json` in that distro.
- **Local admins / port forwarding**: Administrators can modify policies or T3 Code binaries, and users can still port-forward loopback sockets with external tools. Use OS/MDM controls for binary integrity and network isolation.
