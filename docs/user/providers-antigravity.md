# Antigravity

T3 Code runs Google's official Antigravity ACP agent on your selected environment, with a T3-managed CLI installation and sign-in separate from your terminal or IDE, unless you [use your own Antigravity CLI](#manual-binary).

## Set up Antigravity

1. Open **Settings → Providers** (web or desktop), choose your environment, and enable **Antigravity**.
2. Install the managed runtime (requires 1.25+ GiB free disk space; supports macOS Apple Silicon/Intel, Linux x64/ARM64 glibc/musl, and Windows x64/ARM64).
3. Click **Sign in** and complete browser sign-in. Wait for T3 Code to confirm access and load models. (Once installed, you can also sign in from mobile.)

- **Remote sign-in**: Paste the temporary code (or full URL) from Google's completion page into T3 Code's code field.
<<<<<<< origin/main
- **Updates**: An outdated managed runtime updates with your other providers from the sidebar **Update** button (see [Updating](updating.md)), or from **Update Antigravity** in provider settings. T3 Code requires Antigravity **1.5.1+** (1.5.12+ recommended); running threads finish on their original runtime.
=======
- **Manual binary**: Install [Antigravity CLI](https://antigravity.google/docs/getting-started) and set **Binary path** to `agy`. Leave blank to use the managed runtime (or `PATH`).
- **Updates**: An outdated managed runtime updates with your other providers from the sidebar **Update** button (see [Updating](updating.md)), or from **Update Antigravity** in provider settings. T3 Code requires Antigravity **1.5.1+** (1.5.22+ recommended); running threads finish on their original runtime.
>>>>>>> upstream/main

### Sign-in methods

Choose **Sign-in method** in the Antigravity instance settings:

| Method                         | Credentials                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| **Google account**             | Personal Google browser sign-in                                         |
| **Gemini Enterprise**          | Browser sign-in, GCP project, and GCP location                          |
| **Gemini API key**             | API key (no browser required)                                           |
| **Agent Platform / Vertex AI** | API key, or GCP project + location with Application Default Credentials |

API keys are stored outside `settings.json`, and ambient `GEMINI_API_KEY` / Google env vars do not override the instance's configured method.

### Manual binary

Install [Antigravity CLI](https://antigravity.google/docs/getting-started) and set **Binary path** to `agy` (to find it on `PATH`) or to a full path. Leave **Binary path** blank to use the managed runtime (or `PATH`).

When **Binary path** names your own `agy` of Antigravity CLI 1.5.1 or later:

- **Shared profile and login**: The instance has no private profile. The agent uses the CLI's own Google login, settings, and state folder (`~/.gemini/antigravity-cli`), so sign in with `agy` on the environment first. Every instance that uses it shares that login, and its sessions are stored with the CLI's own.
- **Tool permissions**: The CLI's tool-permission setting decides whether it asks before a tool call. When it asks, T3 Code answers by the thread's [permission mode](./permission-modes.md). When the CLI is set to always proceed, tools run without asking in every mode.
- **Generated text**: T3 Code does not use the CLI for titles, commit messages, or other generated text while `~/.gemini/config` holds hooks or MCP servers, because they would run in those helper sessions too. Select another model for generated text.

## Models, planning, and goals

- Models (including Claude and GPT when included in your plan) and thinking levels come from your Antigravity account.
- Use `/plan` for planning, `/compact` to summarize (if supported by your runtime), or `/clear` for a fresh session.
- **Edit from here** starts a fresh Antigravity session with the kept conversation history.
- **Native goals**: Send `/goal <objective>` when supported by your runtime. Use **Stop** to interrupt, then tell Antigravity to stop pursuing it before starting new work (`pause`/`resume`/`clear` are not supported).
- **Subagents**: Batched subagent activity is inspectable read-only via **Subagent work** (**Work** on mobile).
- Antigravity creates empty `.gemini/skills` and `.agents/skills` directories in workspaces on start (untracked by Git).

### Skills and attachments

- **Project skills**: Loaded in priority order from `.gemini/skills`, `.agents/skills`, then `.agent/skills`.
- **Global skills**: Loaded from `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills` (list `~/.agents/skills` in `~/.gemini/config/skills.json` or `.agents/skills.json` to include it).
- **Attachments**: Images and audio go directly to the model; PDFs and text files load as documents; videos and other files pass a saved file path (supported videos go natively to Gemini models).

## Multiple accounts and removal

Add a separate Antigravity instance in **Settings → Providers** for each Google account (runtimes are shared on disk).

| Action                              | Effect                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------- |
| **Disable**                         | Stops sessions; keeps saved login and history.                          |
| **Sign out** (or `/logout` in chat) | Stops sessions and removes saved login; keeps history.                  |
| **Remove downloaded runtime**       | Deletes shared runtime after instances are disabled; keeps credentials. |

## Usage and troubleshooting

- With a Google sign-in and Antigravity 1.5.22+, **Usage → Limits** shows your Gemini and Claude/GPT allowances, read with `agy usage`. **Usage** shows tokens and cost from Antigravity's local history.
- Use **Refresh provider status** (web/desktop) or **Refresh models** (mobile) to reload models and access.
- For `SUBSCRIPTION_REQUIRED` or account restriction errors, see [Google's account plans](https://antigravity.google/docs/plans).
