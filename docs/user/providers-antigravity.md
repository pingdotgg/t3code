# Antigravity

AgentVela runs Google's official Antigravity ACP agent on your selected environment, with an AgentVela-managed CLI installation and sign-in separate from your terminal or IDE.

## Set up Antigravity

1. Open **Settings → Providers** (web or desktop), choose your environment, and enable **Antigravity**.
2. Install the managed runtime (requires 1.25+ GiB free disk space; supports macOS Apple Silicon/Intel, Linux x64/ARM64 glibc/musl, and Windows x64/ARM64).
3. Click **Sign in** and complete browser sign-in. Wait for AgentVela to confirm access and load models. (Once installed, you can also sign in from mobile.)

- **Remote sign-in**: Paste the temporary code (or full URL) from Google's completion page into AgentVela's code field.
- **Manual binary**: Install [Antigravity CLI](https://antigravity.google/docs/getting-started) and set **Binary path** to `agy`. Leave blank to use the managed runtime (or `PATH`).
- **Updates**: Click **Update Antigravity** in provider settings. AgentVela requires Antigravity **1.5.1+** (1.5.12+ recommended); running threads finish on their original runtime.

### Sign-in methods

Choose **Sign-in method** in the Antigravity instance settings:

| Method                         | Credentials                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| **Google account**             | Personal Google browser sign-in                                         |
| **Gemini Enterprise**          | Browser sign-in, GCP project, and GCP location                          |
| **Gemini API key**             | API key (no browser required)                                           |
| **Agent Platform / Vertex AI** | API key, or GCP project + location with Application Default Credentials |

API keys are stored outside `settings.json`, and ambient `GEMINI_API_KEY` / Google env vars do not override the instance's configured method.

## Models, planning, and goals

- Models (including Claude and GPT when included in your plan), thinking levels, and other model options come from `agy acp` for your Antigravity account.
  - **Orchestrator models**: `agy acp` does not yet expose thinking levels or Planner/Executor controls for Orchestrator models (those are only in the standalone `agy` CLI). AgentVela shows them once `agy acp` exposes them as session config options.
- Use `/plan` for planning, `/compact` to summarize (if supported by your runtime), or `/clear` for a fresh session.
- **Edit from here** starts a fresh Antigravity session with the kept conversation history.
- **Native goals**: Send `/goal <objective>` when supported by your runtime. Use **Stop** to interrupt, then tell Antigravity to stop pursuing it before starting new work (`pause`/`resume`/`clear` are not supported).
- **Subagents**: Batched subagent activity is inspectable read-only via **Subagent work** (**Work** on mobile).
- Antigravity creates empty `.gemini/skills` and `.agents/skills` directories in workspaces on start (untracked by Git).

### Skills and attachments

- **Project skills**: Loaded in priority order from `.gemini/skills`, `.agents/skills`, then `.agent/skills`.
- **Global skills**: Loaded from `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills` (list `~/.agents/skills` in `~/.gemini/config/skills.json` or `.agents/skills.json` to include it).
- **Global rules**: `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md` and the rule files in `~/.gemini/config/rules` apply to every Antigravity thread.
- **Global MCP servers**: Servers in `~/.gemini/config/mcp_config.json` are available in Antigravity threads. A new session gives its profile MCP servers up to 10 seconds to finish starting before the first turn. While that file lists servers, Antigravity does not write titles or commit messages, so AgentVela uses another provider for them when one is ready.
- **Attachments**: Images and audio go directly to the model; PDFs and text files load as documents; videos and other files pass a saved file path (supported videos go natively to Gemini models).

## Multiple accounts and removal

Add a separate Antigravity instance in **Settings → Providers** for each personal **Google account** (each instance has its own isolated profile directory; runtimes are shared on disk). **Gemini Enterprise** instances on the same host share one OS keyring sign-in, so changing accounts or signing out affects every Gemini Enterprise instance on that environment.

| Action                              | Effect                                                                                                                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Change account**                  | Replaces the active sign-in, clears cached models/usage/profile caches, and archives old native session databases for local usage stats (existing threads use portable handoff). Personal Google sign-in keeps the current account if cancelled; Gemini Enterprise signs out first. |
| **Disable**                         | Stops sessions; keeps saved login and history.                                                                                                                                                                                                                                      |
| **Sign out** (or `/logout` in chat) | Stops sessions, removes saved login, clears cached models/usage/profile caches, and archives native session databases; thread history is kept.                                                                                                                                      |
| **Delete** / **Reset to defaults**  | Stops sessions and deletes the instance's profile directory, saved credentials, temp directory, and status cache (also clears the shared keyring when removing the last Gemini Enterprise instance); thread history is kept.                                                        |
| **Remove downloaded runtime**       | Deletes shared runtime after instances are disabled; keeps credentials.                                                                                                                                                                                                             |

## Check access and troubleshoot

- Use **Refresh provider status** (web/desktop) or **Refresh models** (mobile) to reload models and access.
- For Google account (**Google account** or **Gemini Enterprise**) instances on Antigravity **1.1.11+**, click **Check usage** in **Settings → Providers** or the **Subscription usage** section in a thread's details panel to run a one-shot local `/usage` check (never polled in the background; API key and Vertex/Agent Platform instances are excluded).
- For `SUBSCRIPTION_REQUIRED` or account restriction errors, see [Google's account plans](https://antigravity.google/docs/plans).
