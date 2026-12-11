# S3 Code Setup Guide

This repository (`colechristini/t3code`) is **S3 Code**, a fork of T3 Code with `sbxctl` sandbox management, shared sessions, and its own release feed and S3 Connect relay.

This guide is written so a person can follow it step by step **and** so you can point a coding agent at it (for example: _"Read `SETUP.md` and set this up for me"_).

---

## For coding agents (Start here)

If a user asked you to follow this guide, work through these steps in order.

### Step 1 — Read-only preflight

Inspect what is already installed before changing files or asking questions:

```sh
uname -sm
for cmd in t3 sbx sbxctl bun vp node claude codex gh modal tailscale aws ssh docker openssl; do
  printf "%-10s %s\n" "$cmd" "$(command -v "$cmd" 2>/dev/null || echo missing)"
done
ls -la ~/.config/sbx ~/.local/bin ~/.t3/bin ~/.modal.toml 2>/dev/null || true
```

### Step 2 — Ask once for undecided choices

Infer whatever is already clear from preflight, then ask the user **one** short batch of questions for anything still unspecified:

1. **S3 Code install mode:**
   - macOS desktop app (`slop3.app`, Apple Silicon)
   - `t3` CLI + server (`scripts/install.sh`, macOS Apple Silicon or Linux x64/arm64)
   - Source checkout (`vp`, required for Linux desktop, Intel Mac, Windows, or contributors)
2. **Coding agent CLI(s):** Which agent(s) to install or verify (at least one: Claude Code, Codex CLI, or another provider in [docs/user/install.md](docs/user/install.md#providers)).
3. **Sandbox mode:**
   - None for now
   - An existing `sbxctl` control plane (`https://…` URL)
   - Local `sbxctl` on this machine — if chosen, ask:
     - **Compute provider:** Modal (recommended), exe.dev, or local Docker trial
     - **Network:** SSH (recommended, works without Tailscale) or Tailscale
     - **Optional features:** GitHub egress token, model proxy vs. in-sandbox agent login, AWS IAM edge sidecar, Docker-in-sandbox, Rex

### Step 3 — Agent guardrails

- **Never write raw secrets or tokens** into `config.toml`, `.sbxctl/config.toml`, `t3.json`, `.env`, or any git-tracked file. Pipe secrets via `sbx secret …` or save Tailscale OAuth files under `~/.config/sbx/` with `chmod 600`.
- **Never overwrite an existing config silently.** If `~/.config/sbx/config.toml` or `~/.config/sbx/sbxctl.config.ts` already exists, back it up or merge changes cleanly. Never edit or point a dev server at `~/.t3/userdata`.
- **Pause for interactive logins and privileged or paid actions.** Ask the user before or when running interactive browser/device logins (`claude auth login`, `codex login`, `modal token new`, `gh auth login`, Tailscale admin ACL/OAuth setup, S3 Connect or control-plane device sign-in), before creating paid cloud sandboxes (`sbx up`), and before creating AWS IAM roles (`sbx aws-setup`).
- **Always pass `--policy-arn` to `sbx aws-setup`.** Omitting `--policy-arn` attaches `AdministratorAccess` to the sandbox role.
- **Dev rules:** Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev, and never kill processes by pattern (`pkill -f`).
- **Finish with verification:** Run the commands in [Verify](#verify) and give the user a short list of any manual UI steps left (such as signing in inside S3 Code or trusting a repo).

---

## 1. Install S3 Code

Pick the option that fits how you want to run S3 Code.

### Option A — Desktop app (macOS Apple Silicon)

1. Download and install the latest macOS DMG:
   - `https://downloads.bpafreereceipts.com/desktop/slop3-latest-arm64.dmg`
   - Installs `slop3.app`, bundles `t3`, and auto-updates from `https://downloads.bpafreereceipts.com/desktop/latest-mac.yml`.
2. Launch `slop3.app`. If `t3` is not yet on your `PATH`, open **Settings → About → t3 command → Add to PATH**, then open a new terminal.

### Option B — `t3` CLI (macOS Apple Silicon, Linux arm64, Linux x64)

```sh
curl -fsSL https://raw.githubusercontent.com/colechristini/t3code/main/scripts/install.sh | sh
```

- Installs the runtime under `~/.t3/runtime/versions/<version>/t3` and writes a launcher at `~/.local/bin/t3`.
- Optional overrides: `T3CODE_HOME`, `T3CODE_INSTALL_BIN_DIR`, `T3CODE_VERSION`, `T3CODE_RELEASE_BASE_URL`.
- Add `~/.local/bin` to your `PATH` if the installer prompts you to.
- Intel Macs (`darwin-x64`) have no standalone `t3` binary; use Option C.
- When linking remotely with S3 Connect, the hosted web client is at `https://app.bpafreereceipts.com` and the relay is at `https://relay.bpafreereceipts.com`.

Common `t3` commands:

| Task                         | Command                     |
| ---------------------------- | --------------------------- |
| Start server and open web UI | `t3` (or `t3 ./my-project`) |
| Start server headless        | `t3 serve`                  |
| Start with remote pairing    | `t3 up`                     |
| Install background service   | `t3 service install`        |
| Update to latest S3 release  | `t3 update`                 |
| Check database / diagnostics | `t3 doctor`                 |

### Option C — Run or build from source (Linux desktop, Intel Mac, Windows, contributors)

1. Install [Vite+](https://vite.plus):

   ```sh
   curl -fsSL https://vite.plus | bash
   ```

   On Windows (PowerShell):

   ```powershell
   irm https://vite.plus/ps1 | iex
   ```

2. Clone the repo and install dependencies:

   ```sh
   git clone https://github.com/colechristini/t3code.git
   # Windows: git clone -c core.longpaths=true https://github.com/colechristini/t3code.git
   cd t3code
   vp i
   ```

3. Optional — enable S3 Connect in source builds by copying the public client identifiers from `.env.example`:

   ```sh
   cp .env.example .env
   ```

   Skip this step if you want cloud features disabled.

4. Start S3 Code in dev mode:

   ```sh
   vp run dev           # server + web UI (open the printed pairing URL)
   # or:
   vp run dev:desktop   # Electron desktop app
   ```

To build desktop installers (`vp run dist:desktop:dmg`, `vp run dist:desktop:linux`, `vp run dist:desktop:win`), see [docs/operations/00_development.md](docs/operations/00_development.md) for OS build prerequisites.

---

## 2. Set up at least one coding agent

S3 Code drives coding agent CLIs installed and authenticated on the host machine. Install and sign in to at least one:

- **Claude Code:** install it and run `claude auth login`
- **Codex CLI:** install it and run `codex login`
- **Other supported agents:** Antigravity, OpenCode, Kiro, Pi, Muse Code, Grok Build, fx, or any ACP agent — see [docs/user/install.md](docs/user/install.md#providers).

Make sure the CLI binary is on the server's `PATH`, or set **Binary path** in **Settings → Providers**.

---

## 3. Set up sandboxes (`sbxctl`)

S3 Code supports two sandbox modes:

| Mode                            | When to use it                                                | What runs on this machine                                                               |
| ------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **Control plane (`sbx serve`)** | Your team runs a shared `sbx serve` server                    | Only S3 Code (web, desktop, or mobile). No local `sbx` CLI or cloud keys needed.        |
| **Local `sbxctl`**              | You run `sbx` on this machine (leave **Control plane** blank) | `sbx` CLI, `~/.config/sbx/`, and your provider credentials (Modal, exe.dev, or Docker). |

---

### Mode A — Connect to an `sbxctl` control plane

1. Open **Settings → Environments → Sandboxes** (web/desktop route `/settings/connections#sandbox-control-plane`), or on mobile open **Settings → Sandboxes → Control plane**.
2. Paste your control plane address (for example `https://sbx.example.com`) into **Control plane** and save.
3. Click **Sign in** under **Account** and approve the OIDC device code in your browser (S3 Code discovers the issuer automatically from `GET <url>/v1`).
4. Sign in to **S3 Connect** under **Settings → Sharing & access** so S3 Code syncs your `s3.account` setting on `[s3]` profiles and connects sandboxes back to your account across desktop, web, and phone.

> **Self-hosting your own relay + control plane?** Follow [docs/operations/02_connect-setup.md](docs/operations/02_connect-setup.md) and [infra/relay/README.md](infra/relay/README.md). To let a control plane link sandboxes directly to listed users' S3 Connect accounts, set `RELAY_SERVICE_LINK_SECRET` and `RELAY_SERVICE_LINK_USERS` on the relay (see [infra/relay/src/auth/ServiceLink.ts](infra/relay/src/auth/ServiceLink.ts)).

---

### Mode B — Install and configure local `sbxctl`

#### 3.1 Install `sbxctl`

1. Install [Bun](https://bun.sh):

   ```sh
   curl -fsSL https://bun.sh/install | bash
   ```

2. Clone [`colechristini/sbxctl`](https://github.com/colechristini/sbxctl) and link `sbx` / `sbxctl`:

   ```sh
   git clone https://github.com/colechristini/sbxctl.git
   cd sbxctl
   bun install
   bun link
   ```

3. Symlink `sbx` into `~/.local/bin`:

   ```sh
   mkdir -p ~/.local/bin
   ln -sf "$(command -v sbx)" ~/.local/bin/sbx
   ```

   **Why this matters:** S3 Code resolves `sbx` in this order ([apps/server/src/sharedSessions/resolveSbxBinary.ts](apps/server/src/sharedSessions/resolveSbxBinary.ts)):
   1. `$SBX_BIN`
   2. `~/.local/bin/sbx`, then `~/.local/bin/sbxctl`
   3. `~/.sbx/bin/sbx`, then `~/.sbx/bin/sbxctl`
   4. `PATH`

   macOS GUI apps and background services often do not inherit `~/.bun/bin` from interactive shell profiles, so `~/.local/bin/sbx` ensures S3 Code always finds it.

Optional environment variables:

| Variable           | Purpose                                                                         |
| ------------------ | ------------------------------------------------------------------------------- |
| `SBX_BIN`          | Explicit path to the `sbx` binary                                               |
| `SBX_OWNER`        | Override the local owner name shown in S3 Code's Sandboxes view                 |
| `SBX_CONFIG_DIR`   | Override `~/.config/sbx`                                                        |
| `SBX_STATE_DIR`    | Override `~/.local/state/sbx`                                                   |
| `SBX_SESSIONS_DIR` | Override `/var/lib/sbx/knowledge/sessions` for shared sessions inside sandboxes |

#### 3.2 Critical S3 Code + `sbxctl` rules

Keep these five rules in mind when authoring `~/.config/sbx/` configs:

1. **Config file precedence:** `sbxctl` reads `~/.config/sbx/sbxctl.config.ts` if it exists, otherwise `~/.config/sbx/config.toml` (never both). In `config.toml`, settings layer as: built-in defaults ← `[defaults.*]` ← `[profiles.<name>.*]`.
2. **Enable `[s3]`, `[t3]`, or `[ssh]`:** Every profile used from S3 Code needs at least one of these plugins enabled (`[t3]` is on by default in `config.toml`). Otherwise S3 Code fails with `Profile "..." has none of the [s3], [t3], or [ssh] plugins enabled.`
3. **Keep `[t3] app = true` (default) when using `[t3]`:** Setting `[t3] app = false` suppresses pairing URLs even when S3 Code calls `sbx up --pair --no-open`. If you only want terminal `sbx up` runs to print pairing links without popping up macOS prompts, set `[t3] auto_pair = false` instead.
4. **Set `t3_version` explicitly with S3 Code installs:** In `config.toml`, `[sandbox] t3_version = "auto"` reads `~/.t3/bin/t3 --version` and runs `npm i -g t3@<version>` inside the sandbox image. Because S3 Code fork versions (`0.1.x-s3.N`) are not published to npm, choose one of:
   - `[defaults.sandbox]` `t3_version = ""` (installs the latest upstream npm `t3`), or pin an upstream npm version such as `"0.1.15"`; **or**
   - `[defaults.t3]` `enabled = false` together with `[profiles.<P>.ssh]` `enabled = true`, so S3 Code bootstraps its own matching server archive over SSH when connecting.
5. **Disable Rex if unused:** `[defaults.rex]` and `[defaults.editor] nvim` are enabled by default in `config.toml`. Add `[defaults.rex]` `enabled = false` if you do not use Rex.app.

#### 3.3 Starter config templates

Choose **one** starter template below and save it to `~/.config/sbx/config.toml` (or `sbxctl.config.ts` for Template 4).

```sh
mkdir -p ~/.config/sbx
```

##### Template 1 (Recommended): Modal + SSH

Prerequisite — sign in to a Modal profile (`~/.modal.toml`):

```sh
modal token new --profile dev
```

Save `~/.config/sbx/config.toml`:

```toml
default_profile = "dev"

[defaults.sandbox]
# Use "" for latest npm t3 (or pin an upstream version like "0.1.15") because
# S3 Code fork versions (0.1.x-s3.N) are not published on npm.
t3_version = ""

[defaults.rex]
enabled = false

[profiles.dev.modal]
profile = "dev"
environment = "dev"

[profiles.dev.ssh]
enabled = true

[profiles.dev.github]
enabled = true

[profiles.dev.sandbox]
cpu = 4.0
memory = 8192
docker = true
# Optional defaults for `sbx up NAME`:
# repo = "owner/repo"
# ports = [{ name = "web", port = 3000 }]

[profiles.dev.sleep]
idle_minutes = 30
```

> **Note:** Inside the sandbox, Claude Code and Codex can use your own logins or API keys unless you configure a model proxy (see Template 3). With `[profiles.dev.t3]` left at defaults (`enabled = true`, `app = true`), or with `[defaults.t3] enabled = false` over `[ssh]`, S3 Code can connect over SSH or pairing.

##### Template 2: exe.dev + SSH

Prerequisite — create a dedicated SSH key and add its public key to [exe.dev](https://exe.dev):

```sh
ssh-keygen -t ed25519 -N "" -f ~/.ssh/exe_dev_sbx
ssh exe.dev ssh-key add < ~/.ssh/exe_dev_sbx.pub
```

Save `~/.config/sbx/config.toml`:

```toml
default_profile = "dev"

[defaults.sandbox]
t3_version = ""

[defaults.rex]
enabled = false

[profiles.dev]
provider = "exe"

[profiles.dev.exe]
ssh_key = "~/.ssh/exe_dev_sbx"
placement = "standalone"
disk = "50GB"
# Set llm = false to keep exe.dev's built-in model gateway off your VMs.
# llm = false

[profiles.dev.ssh]
enabled = true

[profiles.dev.github]
enabled = true

[profiles.dev.sleep]
idle_minutes = 30
```

##### Template 3: Tailscale + Model Proxy (+ optional AWS edge sidecar)

Use this when you run a model proxy (such as CLIProxyAPI) on an always-on host and want every sandbox to join your tailnet.

1. In Tailscale **Access controls**, ensure no allow-all rule covers your sandbox tags, then grant sandbox tags access **only** to your model proxy port:

   ```jsonc
   "tagOwners": { "tag:work-sandbox": ["autogroup:admin"] },
   "grants": [
     { "src": ["autogroup:member", "autogroup:shared"], "dst": ["*"], "ip": ["*"] },
     { "src": ["tag:work-sandbox"], "dst": ["<model-host>"], "ip": ["tcp:8318"] }
   ]
   ```

2. Create a Tailscale OAuth client (**Settings → Trust credentials → OAuth**) with **Keys → Auth Keys: Write** and **Devices → Core: Write** scoped to `tag:work-sandbox`. Save it with restricted permissions:

   ```sh
   install -m 600 /dev/null ~/.config/sbx/tailscale-oauth.json
   # Write {"client_id": "...", "client_secret": "..."} into ~/.config/sbx/tailscale-oauth.json
   ```

3. On your model proxy host, publish the proxy on the tailnet (`tailscale serve --bg --https=8318 http://127.0.0.1:8317`) and add `sbx-placeholder` to its accepted client keys.
   - If you expose a model proxy publicly instead of over Tailscale, **never** accept `sbx-placeholder`. Instead set `key_secret = "sbx-models-key"` in `[defaults.models]` and store the real key via `sbx secret models -p work`.

4. Save `~/.config/sbx/config.toml`:

   ```toml
   default_profile = "work"

   [defaults.sandbox]
   t3_version = ""

   [defaults.rex]
   enabled = false

   [defaults.tailscale]
   enabled = true
   tailnet = "example.ts.net"

   [defaults.models]
   anthropic_base_url = "https://model-host.example.ts.net:8318"
   openai_base_url = "https://model-host.example.ts.net:8318/v1"
   tailnet_forwards = ["model-host.example.ts.net:8318"]

   [profiles.work.modal]
   profile = "work"
   environment = "dev"

   [profiles.work.github]
   enabled = true

   [profiles.work.sandbox]
   docker = true

   # Optional AWS edge sidecar (run `sbx init -p work` and `sbx aws-setup` below):
   # [profiles.work.aws]
   # enabled = true
   # role_arn = "arn:aws:iam::123456789012:role/sbx-work"
   # region = "us-west-2"
   ```

##### Template 4: Local Docker trial (no cloud account)

Use this only to test the `sbx` lifecycle locally with Docker (`sbxctl.config.ts` overrides `config.toml` while present). Note that the local Docker provider refuses `ssh()`, `github()`, `aws()`, `egressHeader()`, and `docker()`, and only runs `t3()` if a network/endpoint is available.

Save `~/.config/sbx/sbxctl.config.ts`:

```ts
import { defineConfig, dockerLocal, nvim, sleep } from "sbxctl";

export default defineConfig({
  profiles: {
    local: {
      provider: dockerLocal(),
      plugins: [nvim(), sleep({ idleMinutes: 5, checkSeconds: 15 })],
      cpu: 2,
      memoryMiB: 4096,
    },
  },
});
```

#### 3.4 Provision secrets and cloud roles (only for enabled plugins)

Run only the commands matching plugins enabled in your config:

```sh
# GitHub egress token ([github] enabled = true):
sbx secret github -p <profile> < /path/to/github-token

# Public model proxy key ([models] key_secret = "..."):
sbx secret models -p <profile> < /path/to/proxy-key

# OpenAI key when using [models] codex_auth = "api-key":
sbx secret openai -p <profile> < /path/to/openai-key

# AWS edge sidecar ([aws] enabled = true; requires openssl and aws CLI):
sbx init -p <profile>
sbx aws-setup -p <profile> --aws-profile <aws-profile> --policy-arn arn:aws:iam::aws:policy/ReadOnlyAccess
```

> **Warning:** Always pass one or more `--policy-arn` flags to `sbx aws-setup`. If you omit `--policy-arn`, `sbx aws-setup` attaches `AdministratorAccess`. Copy the `role_arn` printed by `sbx aws-setup` into `[profiles.<profile>.aws]`.

#### 3.5 Optional per-repository config and setup scripts

- **Repo config (`.sbxctl/config.toml`):** Check `.sbxctl/config.toml` and `.sbxctl/setup.sh` into a repository so teammates share sandbox sizing, ports, and panes while extending their own local profile:

  ```toml
  # .sbxctl/config.toml
  [profiles.app]
  extends = "dev"
  shared = true

  [profiles.app.sandbox]
  docker = true
  ports = [{ name = "web", port = 3000 }]

  [profiles.app.repo.app]
  panes = [{ label = "dev", command = "./dev.sh" }]
  ```

  (Teams can also configure a standalone `shared = true` profile using `aws_secret` for Modal credentials and `per_person = true` for GitHub.)

- **Trust the repo config:** Before S3 Code or `sbx` can read a repo's `.sbxctl/config.toml`, run `sbx trust` inside the repository root (or `sbx trust --base <your-profile>` if your local profile has a different name than `extends`). Re-run `sbx trust` if the config changes.
- **Personal setup scripts:** Put profile-wide boot setup in `~/.config/sbx/profiles/<profile>/setup.sh` and per-repo setup in `~/.config/sbx/profiles/<profile>/repos/<repo>/setup.sh`. Write steps idempotently (installs persist across sleep/wake), and link tools into `/usr/local/bin` because agents do not source shell profiles.

---

## 4. Configure S3 Code & verify

### Configure S3 Code defaults

- **Device default profile:** In **Settings → Environments → Sandboxes → Default profile**, select the default profile for this device (available in both local `sbx` and control-plane modes).
- **Per-project default profile:** In **Settings → Projects → Sandbox → Default profile**, set a project override, or add `"sandboxProfile": "<profile>"` to the repository's `t3.json`.
- **Launch sandboxes:** Open **Sandboxes** (`/sandboxes`) in the sidebar, pick **New sandbox** or an existing sandbox from the branch toolbar run-target selector, or manage a thread's sandbox from the thread details panel.

### Verify

Run these checks on the host machine and confirm each succeeds:

```sh
# 1. S3 Code CLI & at least one agent CLI
t3 --version
claude --version || codex --version

# 2. sbx binary discovery (matches S3 Code's server search path)
test -x ~/.local/bin/sbx || command -v sbx

# 3. Profile discovery (expect exit 0, valid profile(s), no "error", and t3/ssh/s3 plugin)
sbx profile ls --json

# 4. Profile readiness check (expect "ready"; fix anything reported)
sbx doctor -p <profile>

# 5. Dry-run sandbox plan (creates nothing)
sbx plan setup-check -p <profile>

# 6. Sandbox listing
sbx ls --json
```

Optional live cloud smoke test (only run if you want to create and delete a real sandbox):

```sh
sbx up setup-smoke -p <profile> --no-open
sbx sleep setup-smoke -p <profile>
sbx rm setup-smoke -p <profile> --force
```

Finally, open **Sandboxes** in S3 Code and confirm your profile(s) appear without a missing-CLI or untrusted-config error.

---

## 5. Troubleshooting

| Symptom / Error                                                                  | Fix                                                                                                                                                                                            |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sbxctl CLI (sbx) was not found`                                                 | Ensure `sbx` is symlinked at `~/.local/bin/sbx` (or set `SBX_BIN`) and restart S3 Code so the server picks up the binary.                                                                      |
| `Profile "<name>" has none of the [s3], [t3], or [ssh] plugins enabled`          | Enable `[profiles.<name>.ssh] enabled = true` or `[t3]` (`enabled = true`, `app = true`) in `~/.config/sbx/config.toml` (or add `ssh()` / `t3()` in `sbxctl.config.ts`).                       |
| `npm i -g t3@0.1.x-s3.N` fails during sandbox build                              | Set `[defaults.sandbox] t3_version = ""` (or an upstream npm version like `"0.1.15"`), or set `[defaults.t3] enabled = false` and connect via `[ssh] enabled = true`.                          |
| `Repository sandbox config (.sbxctl/config.toml) is not trusted on this machine` | Run `sbx trust` inside that repository directory (or `sbx trust --base <profile>` if mapping to a differently named local profile).                                                            |
| Unwanted `Rex.app` relaunch or macOS pairing dialogs on `sbx up`                 | Add `[defaults.rex] enabled = false` (or `rex.app = false`) and `[defaults.t3] auto_pair = false` in `~/.config/sbx/config.toml`.                                                              |
| Tools installed by `setup.sh` are not found by agents                            | Agents do not load shell profiles (`~/.bashrc`, `~/.zshrc`). Symlink binaries into `/usr/local/bin`.                                                                                           |
| Control-plane sandbox says `not linked to your S3 Connect account`               | Sign in to **S3 Connect** in **Settings → Sharing & access** and verify the profile includes `[s3]` and your `s3.account` matches your S3 Connect email.                                       |
| `sbx doctor` fails to reach the model proxy                                      | Verify the model host is running `tailscale serve` on the configured port, accepts `sbx-placeholder` (tailnet-only), and the Tailscale ACL grants `tag:<profile>-sandbox` access to that port. |
