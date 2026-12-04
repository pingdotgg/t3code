# WorkBuddy

Run [WorkBuddy](https://www.workbuddy.ai) (CodeBuddy) on your T3 Code server. WorkBuddy is disabled by default.

## Set up WorkBuddy

1. Install the WorkBuddy desktop app or CLI on the server machine and sign in.
2. Open **Settings → Providers**, select the environment, enable **WorkBuddy**, and set the paths:
   - **Binary path**: the CodeBuddy/WorkBuddy CLI executable, or a Node.js executable when the CLI is launched through an entry script.
   - **CLI entry path**: optional path to `codebuddy-lite-wb.mjs` when launching through Node.js.
   - **Config directory**: optional config home (for example `~/.workbuddy-ai`) holding models, sessions, and memory. Each instance can point at its own directory for isolated accounts.
   - **Launch arguments**: extra CLI arguments passed to the stream-json session.

> Note: T3 Code does not verify your WorkBuddy login. If the CLI would require sign-in, turns fail until you complete sign-in for that config directory on the host.

- **Desktop app installs**: T3 Code launches the CLI the desktop app ships; sessions appear in the desktop app for the same config directory.
- **Multiple instances**: Add several WorkBuddy instances with different config directories to drive multiple accounts from one host.

## Models, reasoning, and limitations

- **Models**: Reported by the WorkBuddy CLI (refresh provider status after config changes). You can also add allowed IDs under **Custom models**.
- **Reasoning levels**: WorkBuddy models advertise their supported efforts (from Minimal to Max depending on the model); the selected effort is forwarded to the CLI live, including mid-thread.
- **Forks & rewind**: Forking carries conversation context into a new session; rewinding is best-effort (T3 Code's own checkpoint restores files).
- **T3 tools**: WorkBuddy can use T3 Code's MCP tools when reachable (turns continue without them if unavailable).
