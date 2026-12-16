# Pi

Run your existing [Pi](https://pi.dev) (**0.84.3+**, Node.js **22.19+**) installation in T3 Code while keeping Pi's models, auth, extensions, skills, and native session history.

## Set up Pi

1. Install Pi on the server machine (via Pi's installer or `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`).
2. Run `pi` and `/login` in a terminal on the server (over SSH for remote hosts, or set your model provider's API key in the Pi instance's environment variables).
3. Open **Settings → Providers**, enable **Pi**, and refresh. Set **Binary path** if `pi` isn't on `PATH`.

- In **Launch arguments**, `--provider` must be paired with `--model`. Flags that alter Pi's execution mode or session selection are rejected because T3 Code manages them.
- Update installer-managed Pi with `pi update`, or via your package manager (e.g. `nix profile upgrade pi`).

## Features and extensions

- **Models, thinking & speed**: Discovers Pi models, thinking levels, and `serviceTiers` (exposed as a speed picker).
- Anthropic's Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5 get a Fast option without a custom Pi model definition. Fast on Anthropic's Messages API sends `speed`; other selected tiers send `service_tier`. Standard leaves the endpoint's default.
- **Native sessions**: Resume, rollback, and same-instance forks use Pi's native session files; switching providers uses a [portable handoff](./portable-handoffs.md).
- **Skills & extensions**: Pi user and project skills appear in `$`; project settings, extensions, prompts, MCP servers, and system prompt files load for the workspace when **Trust project files** is on (T3 Code passes `--approve`). Extension `select`, `confirm`, `input`, and `editor` dialogs render in the composer, notifications appear in the activity log, and extension statuses appear beside the thread title on web and desktop (under the thread header on mobile; they can lag a session change). Pi terminal titles and widgets have no T3 Code equivalent.
- **Subagents**: T3 Code's `delegate_task` creates full child threads; Pi's example `subagent` extension also displays task progress/results (read-only).

## Permission modes

- **Supervised**: Asks before commands, file edits, and extension tools (reads proceed).
- **Auto-accept edits**: Allows verified workspace edits by Pi's built-in edit and write tools. Other edits, commands, and extension tools ask for approval.
- **Full access**: Allows all tool calls without prompts.

**Auto** is not supported (behaves as Supervised). Changing modes restarts the Pi session and resumes the same conversation. Note that permissions govern Pi tool calls—not an OS sandbox.

## Troubleshooting

- **Untrusted project folder**: If Pi skips project settings, extensions, skills, prompts, MCP servers, or system prompt files, check that **Trust project files** is on for the Pi instance. T3 Code passes `--no-approve` when the setting is off; an explicit `--approve` or `--no-approve` in launch arguments wins. Turning the setting back on affects the next Pi session, so start a new thread or switch the thread's provider session to reload project resources.
- **Discovery fails**: T3 Code keeps Pi usable with `Pi default` so an interactive session can handle startup prompts.
- **Context window**: The context meter is off by default; enable **Settings → Appearance → Thread details → Context window** (see [commands and skills](./composer.md#commands-and-skills)). It appears once Pi reports usage for the thread. Some model providers only report usage when a response completes, so the meter can wait for the first reply.
