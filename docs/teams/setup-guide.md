# Team Owner Production Setup Guide

This guide walks a team **owner** (or **admin**) through setting up a T3 Code Team Server cleanly for production: hosting & HTTPS, team creation, shared model providers, creating and registering a production **GitHub App**, configuring Views & environments, onboarding teammates, and connecting mobile clients.

---

## 1. Choose a Deployment Topology & HTTPS Setup

### Deployment options

- **Small / trusted team (single server):** Run a single `t3server` hosting both the team control plane and the default execution environment.
- **Production / shared company server (recommended):** Run **`t3hub` (`--team-hub-only`)** under a dedicated OS user (`chmod 700`) and attach an unprivileged loopback **`t3runner`** for agent execution so agents cannot access the team database, invites, or encrypted credentials. See [hub-runner-deployment.md](./hub-runner-deployment.md) for systemd units, `bwrap` sandboxing, and `/proc` `hidepid=2` hardening.

### HTTPS & Reverse Proxy requirements

- Serve your Team Server over **HTTPS** (via Caddy, Nginx, Traefik, or Tailscale Serve), e.g. `https://t3.example.com`. GitHub requires HTTPS for non-`localhost` OAuth callback URLs.
- Forward both HTTP and WebSocket upgrades (`/ws`) to the Team Server.
- **Do not put an external Basic Auth or SSO wall in front of `/api/team/github/oauth/callback`** — GitHub redirects users' browsers directly to that endpoint during OAuth sign-in, and T3 Code validates the signed `state` + PKCE `code_verifier` (plus a confirmation code for cross-origin apps) server-side.
- If your Team Server is **only reachable on a private LAN or Tailscale** without a public/browser-accessible callback URL, enable **Device Flow** on your GitHub App (Step 3 below) so teammates can connect using a one-time code instead.

---

## 2. Initialize Your Team & Workspace Branding

1. Connect your T3 Code Team desktop or web client to your Team Server.
2. Open **Settings → Teams** and click **Create Team**.
3. Enter:
   - **Team name** (required, e.g. `Acme Engineering`).
   - **Your pseudo** (your unique handle in the team, e.g. `alice`, shown as `alice: <title>` on your threads).
4. Once created, you become the team's initial **`owner`**.
5. _(Optional)_ In **Settings → Teams → Overview**, customize the **Team logo** (monogram + color, emoji, Lucide icon, or an uploaded PNG/JPEG/WebP/sanitized SVG image ≤ 256 KB). All teammates see it in their left-sidebar workspace circle switcher (`me` + teams).
6. Assign shared repositories to the team via **Project Settings** or when creating/cloning a project (toggle **Assign to team**).

---

## 3. Configure Team Model Providers (Once on the Team Server)

Team providers are authenticated **only once by an `owner` or `admin` on the Team Server**. Teammates never enter company API keys or sign in to team model subscriptions on their laptops—team projects automatically provision isolated `team:<teamId>:*` profiles and never fall back to personal subscriptions.

Open **Settings → Teams → Providers & GitHub → Team Providers → + Add Provider**:

| Delivery strategy | When to use                                                                                     | How it works                                                                                                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`proxy`**       | API-key / gateway providers (Anthropic API, OpenAI API, Gemini API/Vertex, OpenRouter, LiteLLM) | Execution environments call `/api/team/provider-proxy/:id/*` using the member's team session; the real API key never leaves the Team Server.                                                                                                                                        |
| **`token-lease`** | OAuth subscription harnesses (Antigravity/Gemini, Codex ChatGPT, Claude OAuth)                  | Use **"Link from Team Server's signed-in provider"** (recommended) or expand **Advanced: manual OAuth credentials**. The Team Server holds the sole `refresh_token` and issues short-lived (~1 h) access-token leases without ever sending a `refresh_token` to laptops or runners. |
| **`remote-only`** | Drivers that cannot safely proxy or lease credentials                                           | Available strictly on remote team environments, never on local laptops.                                                                                                                                                                                                             |

---

## 4. Create & Register the Production GitHub App

Each teammate authenticates with their own GitHub account so commits, pushes, PRs, and reviews happen under their real GitHub identity (via the per-turn credential broker).

**Creating a GitHub App is strongly recommended over an OAuth App** because it gives fine-grained repository permissions, short-lived 8-hour user tokens paired with **6-month `refresh_token`s** that the Team Server auto-refreshes offline (essential for member-owned scheduled tasks), and built-in **Device Flow**.

### 4.1 Create the GitHub App on GitHub

Go to **Organization Settings** (recommended for a company team; or your personal GitHub **Settings** if you have no org) → **Developer settings** → **GitHub Apps** → **New GitHub App**:

- **GitHub App name:** e.g. `T3 Code — Acme Engineering`
- **Homepage URL:** `https://<your-team-server>` (e.g. `https://t3.example.com`)
- **Callback URL:**
  ```text
  https://<your-team-server>/api/team/github/oauth/callback
  ```
  _(Must match the exact **Authorization callback URL** displayed in T3 Code Team's **Settings → Teams → Providers & GitHub**—same scheme, host, and port, no extra trailing slash.)_
- **Expire user authorization tokens:** **Checked** _(enabled by default; produces 8 h access tokens + 6-month refresh tokens managed automatically by the Team Server)_.
- **Request user authorization (OAuth) during installation:** Optional (leave unchecked).
- **Enable Device Flow:** **Checked** _(required for connecting from private LAN/Tailscale servers or headless flows via one-time code)_.
- **Webhook:** **Uncheck "Active"** _(T3 Code does not require GitHub webhooks for OAuth authentication)_.

#### Required Permissions

- **Repository permissions:**
  - **Metadata:** `Read-only` _(required automatically)_
  - **Contents:** `Read and write` _(clone, fetch, push, commits, branches)_
  - **Pull requests:** `Read and write` _(create, review, comment, merge PRs)_
  - **Issues:** `Read and write` _(read, create, comment, close issues)_
  - **Checks** & **Actions:** `Read-only` _(set to `Read and write` if agents should be able to re-run CI checks)_
  - **Workflows:** `Read and write` _(only if agents should be permitted to edit `.github/workflows/*`)_
- **Account permissions:**
  - **Email addresses:** `Read-only` _(automatically populates each member's Git commit email)_
- **Where can this GitHub App be installed?** Select **Only on this account** for a private team.

Click **Create GitHub App**.

### 4.2 Generate Client Secret & Install the App on Your Repositories

On the newly created GitHub App page:

1. Copy the **Client ID** (starts with `Iv...`).
2. Click **Generate a new client secret** and copy the **Client Secret** immediately.
3. **Install the App on your organization / repositories (do not skip this step):**
   - Open the **Install App** tab in the left sidebar of your GitHub App settings.
   - Click **Install** next to your organization (or account) and choose **All repositories** or select the specific repositories your team uses.
   > [!IMPORTANT]
   > With GitHub Apps, user-to-server OAuth tokens can **only** access repositories where the GitHub App is installed—even if the signed-in user has access to those repositories on GitHub. If `git push` or `gh` returns `404` / `403`, verify the App is installed on that repository.

### 4.3 Register the GitHub App in T3 Code Team

1. Open **Settings → Teams → \<Your Team\> → Providers & GitHub**.
2. In the **GitHub OAuth / App** section:
   - **Mode:** `GitHub App`
   - **Client ID:** paste the `Iv...` Client ID
   - **Client Secret:** paste the Client Secret
   - _(GitHub Enterprise Server only: click **Enterprise URLs** and set your custom GitHub Web and API base URLs.)_
3. Verify the read-only **Authorization callback URL** shown by T3 Code Team matches the Callback URL configured in GitHub.
4. Click **Save configuration**.

### 4.4 How Teammates Connect Their GitHub Accounts

Right after joining a shared team, teammates are prompted with a non-blocking **GitHub setup** dialog (with a **Skip for now** option). If skipped, a prominent orange warning banner appears above the composer on team drafts/threads reminding them that GitHub actions are unavailable, with a one-click link to finish setup.

Each member can also manage their GitHub connection anytime under **Settings → Teams → \<Your Team\> → Providers & GitHub** and choose one of:

- **Connect with GitHub** (browser OAuth + PKCE; when using a separate web origin such as `app.t3.codes`, paste the one-time confirmation code shown on the callback page to finish linking).
- **Connect via Device Code** (opens `github.com/login/device` and enters the displayed code—works even when the Team Server is behind a private Tailscale/LAN address).
- **Use a Personal Access Token instead** (fine-grained PAT fallback if preferred).

Members can optionally override their **Git author name** and **Git author email** under **Git commit author overrides**.

> [!NOTE]
> Every team automatically includes a default editable English pre-prompt (**"GitHub access via T3 Code tools"** under **Settings → Teams → Skills & Pre-prompts**) instructing agents across all harnesses to use T3 Code's per-turn authenticated GitHub MCP tools (`github_status`, `github_search`, `pull_request_*`, `ci_logs`, `ci_rerun`, `*_issue`) rather than ambient `gh` CLI credentials.

### 4.5 _(Optional)_ Configure a Dedicated Team Automation GitHub Account

Team-owned scheduled tasks (`scheduled: <title>`, created by `owner`/`admin`) **never** borrow a human member's GitHub credentials.

- If your team-owned scheduled tasks need GitHub access (e.g. triaging issues or opening automated PRs), configure a dedicated bot/service account fine-grained PAT under **Team Automation GitHub Account** in **Settings → Teams → Providers & GitHub**.
- If you leave it unconfigured, team-owned scheduled tasks still run cleanly with **no GitHub credentials** (ideal for read-only analysis, checks, or reporting).
- Member-owned scheduled tasks (`<pseudo> (scheduled): <title>`) automatically use the creator's own GitHub connection (auto-refreshed offline via the GitHub App `refresh_token`).

---

## 5. Configure Views, Environments & Invite Teammates

### Views (visibility & posting rules)

Open **Settings → Teams → Access & Environments → Views**:

- The built-in **Default View** is readable and postable by all team members.
- Create additional Views (e.g. `Admins`, `Security`, `Read-only Broadcast`) with independent **Read** and **Post** rules by role and/or specific member IDs.
- Remember: thread creators can always post in their own _unlocked_ threads; locking a thread (`owner`/`admin`) restricts posting to `owner` and `admin` only.

### Environments

Open **Settings → Teams → Access & Environments → Environments**:

- In `--team-hub-only` mode, attach your loopback `t3runner` (see [hub-runner-deployment.md §3](./hub-runner-deployment.md#3-attach-t3runner-to-t3hub-over-loopback)).
- Attach any additional remote `t3server` hosts (e.g. GPU box, staging host) and configure per-environment ACLs (default: all roles; optionally restrict to specific roles/members).

### Inviting Members & Roles

Open **Settings → Teams → Overview & Members → Invites**:

1. Pick the granted **role** (`regular`, `modo`, `admin`, or `owner`—up to your own role), optional **prefilled pseudo**, **max uses**, and **expiration** (hours).
2. Share the generated invite link (`t3code-team://team/join?...`) or have the member click **Join manually with server URL & token** in Settings.

| Role          | Typical use                    | Key permissions                                                                                                                                                                        |
| ------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`owner`**   | Team creator / principal admin | Full control, transfer ownership, delete team (at least one active `owner` is always required).                                                                                        |
| **`admin`**   | Infrastructure / lead admin    | Manage Views, lock threads, Team Providers, GitHub App/Automation account, Environments/ACLs, Team-owned scheduled tasks, Team logo, invite up to `admin`.                             |
| **`modo`**    | Tech lead / moderator          | Invite up to `modo`, move thread Views, manage Team Skills & Pre-prompts, `Interrupt` unlocked turns, pause/delete member scheduled tasks, emergency-pause team-owned scheduled tasks. |
| **`regular`** | Standard team member           | Create local & remote team threads, follow/unfollow & per-member snooze, leave Thread Notes, create/manage own member scheduled tasks (`<pseudo> (scheduled): `).                      |

---

## 6. Configure Team Skills, Pre-Prompts & Scheduled Tasks

- **Team Skills & Pre-prompts** (**Settings → Teams → Skills & Pre-prompts**, manageable by `owner`/`admin`/`modo`):
  - Add pure-Markdown skills (`SKILL.md` + optional Markdown/text references—no executable scripts) scoped to `*` (all providers) or a specific driver (`antigravity`, `codex`, `claudeAgent`, etc.). They auto-sync to teammates' isolated `team:<teamId>:*` profiles without modifying personal `~/.gemini` / `~/.codex` / `~/.claude`, giving team skills precedence on slug collision.
  - Add **`thread`**-scoped pre-prompts (injected once per session, prefix-cached) and short **`turn`**-scoped pre-prompts (re-injected every turn; keep Codex turn pre-prompts under 4,000 bytes).
- **Scheduled Tasks** (**Settings → Scheduled Tasks**):
  - **Team-owned (`scheduled: <title>`):** Created/edited/run by `owner`/`admin`; paused in emergencies by `modo`; uses Team Automation GitHub account (or none).
  - **Member-owned (`<pseudo> (scheduled): <title>`):** Created by any active member; visible to everyone with View + Environment access (webhooks redacted); editable/`Run now` strictly by the creator; pausable/deletable by `owner`/`admin`/`modo`; inherits creator's live permissions and offline auto-refreshed GitHub credentials (fails closed with a reconnect alert if the creator's GitHub grant expires/revokes).

---

## 7. Connect the Official Upstream Mobile App

No custom mobile build is needed—teammates install the official upstream T3 Code iOS/Android app:

1. From Desktop or Web, each member opens **Settings → Teams → Mobile** (or **Connect mobile**) to generate a member-bound pairing QR code.
2. Scan the QR code in the official T3 Code mobile app. The mobile session automatically inherits the member's pseudo, role, Views, Follows, per-member Snooze state, filtered push notifications, and GitHub identity.
3. Configure **Visible threads on upstream mobile** (`My threads + followed` by default, or `All accessible team threads`) from Desktop/Web Settings.

---

## 8. Production Verification Checklist & Troubleshooting

### Pre-launch checklist

- [ ] Team Server reachable over **HTTPS** (and `/api/team/github/oauth/callback` not blocked by external proxy auth).
- [ ] If using a shared host, **`t3hub --team-hub-only`** runs as a dedicated `chmod 700` OS user with **`t3runner`** attached over loopback.
- [ ] **GitHub App** created with **Expire user authorization tokens** + **Enable Device Flow** enabled, **Client Secret** saved, and **App installed on your organization's repositories**.
- [ ] At least one **Team Provider** configured and verified on both a remote thread and a teammate's local thread.
- [ ] At least **two `owner`s** (or a backed-up recovery admin) so the team cannot be orphaned.
- [ ] Regular backups scheduled for the Team Server's data directory (`statev2.sqlite` + secret store).

### Common issues

| Symptom                                                                     | Cause & Fix                                                                                                                                                                              |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git push` or `gh pr create` returns `404` / `403` after GitHub App sign-in | The GitHub App was created, but not **installed** on that org/repository. Open **GitHub App → Install App** and grant access to the target repos.                                        |
| GitHub OAuth returns `redirect_uri_mismatch`                                | The Callback URL in GitHub App settings does not match `https://<team-server>/api/team/github/oauth/callback` verbatim (check `https://`, hostname, port, and trailing slash).           |
| OAuth callback fails on a private Tailscale/LAN server                      | Browser cannot reach the callback or GitHub rejects non-HTTPS URLs. Use **Connect via Device Code** (ensure **Enable Device Flow** is checked on the GitHub App).                        |
| Member's offline scheduled task fails with `"GitHub reconnect required"`    | The member's GitHub App refresh token (6 months) or PAT expired, or was revoked on GitHub. Have the member click **Reconnect with GitHub** in **Settings → Teams → Providers & GitHub**. |
| Teammate cannot see an attached runner or a View                            | Check **Settings → Teams → Access & Environments** and verify the member's role or `memberId` is included in both the environment's `accessRule` and the View's `readRule`.              |

## Web-only teammates over an SSH tunnel

No desktop app or local T3 environment is required. Keep a tunnel to the team server running:

```sh
ssh -L 3773:127.0.0.1:3773 <server>
```

Open `http://localhost:3773` in your browser. The pairing page shows **Join your team**:
enter the invite token (or paste a web invite or `t3code-team://` invite) and choose
an unused pseudo. You can also open a web invite directly. If port 3773 is busy,
choose another local port, for example `-L 4773:127.0.0.1:3773`, and open
`http://localhost:4773` instead.

Joining creates a 90-day HttpOnly browser session for your member identity. The
browser opens the team workspace directly; it does not create a personal workspace
or ask you to configure providers on your machine. Threads, files, diffs, terminals,
notes, scheduled tasks and settings use the team server and your role's permissions.

Connect GitHub in the onboarding dialog or **Settings → Teams → Providers & GitHub**.
Browser OAuth uses the forwarded browser origin; the GitHub OAuth application's
callback must allow that origin and port. Device flow and a fine-grained PAT are
also available. Skipping GitHub setup leaves the composer reminder so you can
connect later.

If you clear cookies or use a different browser, ask an owner or admin for a
**Sign-in link** from **Settings → Teams → Members**. Open the web link through
your tunnel (adjust its local port to match yours), confirm **Sign in as your
pseudo**, and resume the same member identity, threads and GitHub connection.
Sign-in links expire after 24 hours and work once. Suspending or removing a member
invalidates outstanding links. Admins can only issue links within their role ceiling.
Treat invite and sign-in links as credentials; share them privately.

Admins using the browser receive web links on their current origin, including
`localhost` over SSH. Desktop admins receive web links on the selected team server's
origin; teammates may need to substitute their forwarded origin. The standalone
Linux server remains `t3`, with home `~/.t3` and default port `3773`.

The desktop app is **T3 Code Team**, uses `~/.t3-team`, port `3774`, and installs
its optional CLI as `t3-team`. It can coexist with upstream T3 Code. Only
`t3code-team://` and `t3code-team-dev://` links open this app; upstream schemes are
not accepted.
