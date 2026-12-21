# ACP providers

T3 Code can run any coding agent from the official [ACP Registry](https://agentclientprotocol.com/get-started/registry) or any local ACP-compatible command. Enable built-in providers such as Codex, Claude, Grok Build, OpenCode, Pi, and Antigravity directly in **Settings → Providers**.

T3 Code negotiates ACP v2 preview when supported and falls back to ACP v1 automatically. For `claude-agent-acp`, set `CLAUDE_AGENT_ACP_EXPERIMENTAL_V2=0` in the instance's environment overrides if you need ACP v1.

## Add an agent

- **From the ACP Registry**: Open **Settings → Providers → Add provider → Show more**, search for an agent compatible with your server, click **Add**, and complete sign-in. Registry agents are third-party code—review an agent's source and license before adding it.
- **Local ACP command**: Under **Show more → Local ACP command**, enter the executable path/name, literal arguments (one per row—no shell expansion; e.g., `dsh` with `--profile` and `acp`), and a display name.

## Installation and updates

Registry agents run on your T3 Code server (including when accessed remotely) and install under `<t3-home>/tools/<agent-id>/<version>/` with SHA-256 verification when provided. T3 Code checks for Registry updates in the background and installs them on the next provider refresh. Set **Executable override** to use your own local binary instead.

## Sign in

Open the agent's account section in **Settings → Providers** and click **Sign in** (choose an auth method if multiple are offered).

- **Browser sign-in**: Opens the auth URL on your device while the agent runs on the server.
- **Terminal sign-in**: Runs in an in-app terminal on the server (or uses a response field on mobile).
- **API keys**: Add required variables in the instance's **Environment** settings.

Credentials stay in the agent's own store; changing a shared login stops running threads for that agent on the server while keeping history.

## Jcode

Install Jcode on the machine hosting T3 Code and make `jcode` available on that machine's `PATH`.
In the ACP Registry step, select **Use Jcode**, confirm the instance, then add it. T3 Code runs
`jcode acp --quiet`; Jcode uses its own daemon and account configuration. With a route-aware
Jcode runtime, pick a model, then choose its provider when more than one is available. The
provider choices also show the API method. Update Jcode on the server machine if these choices are
missing. Jcode connects to the MCP servers T3 Code supplies, so Jcode sessions can call T3 Code's
tools, such as `send_to_user`, `delegate_task` and the pull request tools.

Recent Jcode builds also report their own work to T3 Code. A message you send while Jcode works
joins the running turn at its next safe point, such as after the running tool, and shows as unread
until Jcode reads it. On the Claude Code runtime that point is the end of Claude Code's own turn.
Jcode swarm workers and Claude Code subagents open as child threads. A worker keeps reporting
its progress after your turn ends, and its full transcript appears in its thread once it finishes
or waits for instructions; a Claude Code subagent shows its prompt and result but not its inner
tool calls. Background commands don't keep the turn running unless Jcode waits on them with
`t3_background_wait`; the thread then stays Working until they end, for at most two hours, and a
message you send meanwhile ends the wait and starts at once. Otherwise Jcode may reply on its own
in a new turn when one finishes. A permission request Jcode sends after its turn ends opens a new
run, so T3 Code asks you. The usage limits view shows the accounts saved with
`jcode login` and the Claude Code login, and a usage-limit error shows when the limit resets.
Older Jcode builds keep the plain ACP behavior.

## Models, commands, and native sessions

- **Models & options**: Reported automatically by the agent in the model picker. Add unlisted model IDs under **Custom models**.
- **Commands & skills**: Agent slash commands appear under **Provider** in `/`; `$`-prefixed commands appear in the `$` skill menu.
- **Native sessions**: When supported by the agent, expand its provider card, choose a project, and select **List sessions** to import existing sessions into T3 Code threads.
- **Text generation**: Select an ACP model in **Settings → Threads → Text generation model** to generate titles, commit messages, and PR descriptions.

## Permissions and terminals

Registry agents enforce their own sandbox and approval rules (switchable via their mode picker in model options). When an agent asks for approval, T3 Code answers according to the thread's [permission mode](./permission-modes.md):

- **Supervised**: Shows approval requests in chat.
- **Auto-accept edits**: Auto-approves edits inside the thread's folders; asks for everything else.
- **Auto** and **Full access**: Approves automatically.

File reads and searches never wait for approval. Devin runs commands in T3 Code terminals; other agents run their own terminals and report output/exit status.

## Token usage

T3 Code records per-turn token usage from any ACP agent that returns standard `PromptResponse.usage` counters (leaving turns as unavailable when an agent omits `usage`). Older agents that report cumulative session totals instead of per-turn counters can inflate recorded turn totals until fixed upstream.

## Checkpoints

Checkpoint rollback restores workspace files as usual. Because ACP agents cannot rewind their own conversation, the next turn starts a fresh session with the kept conversation history.
