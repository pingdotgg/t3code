# Welcome page

The Welcome page runs on a fresh local installation to help you verify an agent, optionally import existing projects and conversations, and connect the mobile app. Only one ready agent is required to start.

- On a fresh desktop install, it first offers an optional sign-in to T3 Connect. Signing in opens T3 Connect setup, where you choose what to share. **Skip for now** goes straight to agent setup, and you can sign in later from the bottom of the Settings sidebar.
- Reopen it anytime from **Settings → About → Welcome page → Open**.
- To import more projects later, open **Settings → Projects → Import projects and their threads**. It scans the environment shown there and opens the full project list; pick another environment in Settings to import from it.
- Hosted `app.t3.codes` skips this page and prompts you to sign in to T3 Connect and run `t3 connect` on your computer instead.

## Before you start

When the computer is missing a tool that setup needs, a **Tools** row lists it first. Skip any item to set up without it; **Show skipped tools** lists it again. While curl is missing on Linux, agents that install with their vendor's script wait for it.

- **macOS**: **Install** opens Apple's installer for the Command Line Tools, which include Git.
- **Windows**: **Install** runs `winget install --id Git.Git` in a terminal on the page. Without winget, **Download** opens the Git for Windows page. Git Bash is listed when Claude Code is turned on and Git Bash is missing. To install OpenCode on Windows, you also need npm, which comes with Node.js.
- **Linux**: Shows the command for your package manager. **Install** runs it when it needs no administrator password (you are root, or `sudo` needs no password); otherwise **Copy command** and run it in your own terminal.

The list checks again when the install finishes and when you come back to the window. Threads without a project work without Git.

## Start free

When no agent is ready, **Start free** installs OpenCode and opens a thread on its free models. The row shows its progress until the thread opens, and offers **Try again** if it fails. The free models need no account, are rate-limited, and are provided by OpenCode. To use a subscription instead, sign in to an agent below. When OpenCode offers no free models, or an administrator's policy turns OpenCode off, **Start free** is not offered and setup works as usual.

On the mobile app, **Settings → Providers** offers the same choice for a computer with no ready agent, and lists tools that computer is missing.

## Agents

Claude Code, Codex, and Antigravity are always listed first. Other agents on the computer follow, then **Add more agents** for everything else.

**Set up** opens one agent and walks you through numbered steps. Only one agent is open at a time.

1. **Install**: Installs the official CLI with the vendor's own installer. **Show command** shows what runs. Skipped when the CLI is already installed.
2. **Sign in**: Press **Open** to open the vendor's sign-in page in a new tab. Nothing opens until you press it.
3. **Paste the code**: When the page shows a code, paste it and press **Finish**. On the same computer the page finishes the sign-in by itself, so there is no third step.

Codex on another device shows a code instead: copy it, then enter it on the page that **Open** shows. **Other ways to sign in** lists other methods, such as an API key, and a terminal. **Cancel** stops the agent's install or sign-in.

- **Set up all**: Installs every agent that is not ready at the same time, then opens them one by one. When one is ready, the next one opens.
- **Older servers**: When the computer cannot install or sign in for you, the step opens a terminal with the command typed in.
- **Outdated or other agents**: **Update** or selecting the agent opens its page in **Settings → Providers**. **Browse** opens the ACP Registry.
- **Desktop CLI**: Click **Add to PATH** if the `t3` command isn't yet on your shell `PATH`.
- **From a chat**: When an agent is not installed or not signed in, its banner offers **Set up**, which opens this page with that agent's setup started.

Projects and the phone open once one agent is ready. Click **Start** then, or **Start without an agent** to enter the app immediately.

## Phone

Select **Set up** to scan the QR code for iOS or Android, then sign in to T3 Connect on both devices. If T3 Connect is unavailable or disabled by policy, pair with a code from **Settings → Sharing & access**.

## Projects and conversation import

T3 Code scans directories used by Claude Code, Codex, and Pi (turn on Pi under **Add more agents** to include Pi sessions).

- Git repositories active in the last 30 days with at least three conversations are pre-selected (excluding already-added projects, Codex scratch directories, and `Downloads`). Use **Review all** to customize the selection.
- Conversations active in the last 30 days are imported so you can continue them in T3 Code.

### Import limits

Conversation import is best-effort:

- Keeps the first user prompt and the most recent visible user/assistant messages (up to 200 messages total), omitting tool activity and attachments.
- Skips malformed/empty sessions, files over 4 GiB, sessions over 32 MiB of kept text/metadata, or sessions with over 100,000 records.
- Each import pass reads up to 100 conversations and 4 GiB per project. Reopen the Welcome page and select the project in **Review all** to continue importing a larger batch; already-imported conversations are skipped.
