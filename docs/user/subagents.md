# Subagents and delegation

For parallel edits, ask the agent to delegate each task in a separate Git worktree. Each starts at the parent commit. **Uncommitted edits stay behind.** Commit needed changes first. Without isolation, agents can edit the same files.

Use `@` to suggest another model or ask for a [linked machine](./remote-access.md#link-another-environment). A delegated agent can't exceed the parent's [permissions](./permission-modes.md).

Expand the work duration or tap the mobile agent count. Open a delegated thread to send instructions or approve work. Provider-native agents are read-only here. Message their parent instead.

Stopping the parent also stops delegated work. Finish or cancel it before archiving. Ask the parent to [watch PRs](./source-control.md#linked-pull-requests-and-watching).
