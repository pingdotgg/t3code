# Outside agents

To let another app control T3 Code, run **Use T3 Code in another app (MCP)** from the command palette. For the reverse direction see [MCP servers and skills](./tools.md).

**Access covers the environment.** A project ID selects a target without restricting access to it. Don't authorize a client that should only see one project.

Enable [T3 Connect](./remote-access.md) for cloud assistants. Copy **MCP URL** in **Settings → Sharing & access** or run `t3 mcp url` on the host. OAuth needs HTTPS or localhost.

## CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T3 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t3 auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

Call `t3_thread_launch` with a `title`, a `message` and either `projectId` or `scratch: true`. Include a unique `clientRequestId` for recovery. Follow up with `t3_thread_wait` or `t3_thread_read`. Outside agents can't be woken automatically.

If a launch reply is lost, call `t3_thread_list` in the same session and environment before retrying. Pass the original `clientRequestId` and `projectId`. For Scratch, replace `projectId` with `allProjects: true`.

Use `t3_environment_read` with `includeGpu: true` to inspect a connected machine's hardware. The storage tools are available only inside a local Full access thread. There, `t3_storage_analyze` lists disks or scans a folder. Use `t3_storage_manage` only after the user confirms the item, action and any destination.

- Find a project with `t3_project_list` and pass its id to `t3_worktree_inventory` for all Git checkouts, including detached worktrees. `t3_worktree_list` lists branch refs for a thread.
- With Full access and the user's confirmation, `t3_worktree_remove` removes one eligible checkout and keeps its branch. Pass the inventory's path, branch and commit as `path`, `expectedBranch` and `expectedHead`, plus `confirm: true`. Only pass `allowUnmerged: true` if the user accepts removal without a verified merge.

## Host scripts (`t3 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread send "$id" "Start over: review the diff" --fresh
t3 thread show "$id"
t3 thread configure "$id" --provider codex --model gpt-5.5
t3 thread settle "$id"
t3 thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Without `--worktree`, a thread starts where the project's new threads do by default. Pass `--local` to start it in the project folder even when that default is a new worktree.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `configure` changes the next turn's model. Wait for idle before switching providers.
- `send` answers a pending question. Use `--fresh` for a new session after answering. Literal `/clear` here sends text.
- Use `t3 thread unsettle` or send a message to reopen.
