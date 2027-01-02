# Pi

Run your existing [Pi](https://pi.dev) (**0.84.3+**, Node.js **22.19+**) installation in T3 Code while keeping Pi's models, auth, extensions, skills, and native session history.

## Set up Pi

1. Install Pi on the server machine (via Pi's installer or `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`).
2. Open **Settings → Providers**, enable **Pi**, and refresh. Set **Command** if `pi` isn't on `PATH`.
3. Pick an account under **Account** (ChatGPT, GitHub Copilot, Google AI Ultra, Kimi Code, Meta Muse, or SuperGrok) and click **Sign in**. For API keys, set your model provider's key in the Pi instance's environment variables, or run `pi` and `/login` on the server.

Before Pi 1.5.1, follow the `/login` and `/quit` instructions in the sign-in terminal.

To sign out, run `pi auth logout` with the service on the server: `openai-codex`, `openai`, `github-copilot`, `google-ai-ultra`, `kimi-coding`, `meta`, or `xai`. It also removes a saved API key for that service. If this provider has its own `PI_CODING_AGENT_DIR` or `--agent-dir`, set `PI_CODING_AGENT_DIR` to that folder first. Before Pi 1.5.1, use `/logout` in Pi. If `--agent-dir` or `PI_CODING_AGENT_DIR` is relative, manage sign-in from that workspace or use an absolute path to enable it in Settings.

- In **Launch arguments**, `--provider` must be paired with `--model`. Flags that alter Pi's execution mode or session selection are rejected because T3 Code manages them.
- Update installer-managed Pi with `pi update`, or via your package manager (e.g. `nix profile upgrade pi`).

## Features and extensions

- **Models, thinking & speed**: Discovers Pi models, thinking levels, and `serviceTiers` (exposed as a speed picker).
- Anthropic's Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5 get a Fast option without a custom Pi model definition. Fast on Anthropic's Messages API sends `speed`; other selected tiers send `service_tier`. Standard leaves the endpoint's default.
- **Native sessions**: Resume, rollback, and same-instance forks use Pi's native session files; switching providers uses a [portable handoff](./composer.md#switch-providers).
- **Skills & extensions**: Pi user and trusted project skills appear in `$`. Extension `select`, `confirm`, `input`, and `editor` dialogs render in the composer, notifications appear in the activity log, and status text appears near the composer.
- **Subagents**: T3 Code's `delegate_task` creates full child threads; Pi's example `subagent` extension also displays task progress/results (read-only).

## Permission modes

- **Supervised**: Asks before commands, file edits, and extension tools (reads proceed).
- **Auto-accept edits**: Allows verified workspace edits by Pi's built-in edit and write tools. Other edits, commands, and extension tools ask for approval.
- **Full access**: Allows all tool calls without prompts.

**Auto** is not supported (behaves as Supervised). Changing modes restarts the Pi session and resumes the same conversation. Note that permissions govern Pi tool calls—not an OS sandbox.

## Troubleshooting

- **Untrusted project folder**: If Pi skips project extensions/skills/MCP, run `pi` in that folder on the server (with the same `PI_CODING_AGENT_DIR` if set), run `/trust`, and start a new thread in that worktree. Add `--no-approve` to launch arguments to keep project files disabled without the notice.
- **Discovery fails**: T3 Code keeps Pi usable with `Pi default` so an interactive session can handle startup prompts.
- **Context window**: Enable **Settings → Appearance → Thread details → Context window** (some model providers report usage only after the first reply completes).
