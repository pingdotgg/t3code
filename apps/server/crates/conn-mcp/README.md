# conn-mcp

`/mcp` for the Conn Server: the T3 tool server that agents inside a thread, and outside callers
such as Orbit's Swamp, call over MCP. The T3 server (`apps/server/src/mcp/McpHttpServer.ts`) is
the reference; this crate is our own implementation on the `Engine` trait.

| Path                              | Holds                                                             |
| --------------------------------- | ----------------------------------------------------------------- |
| `src/transport.rs`                | Streamable HTTP, JSON-RPC, MCP sessions                           |
| `src/credentials.rs`              | Agent tokens per provider session                                 |
| `src/catalog.rs`, `catalog.jsonl` | The T3 tool definitions we serve, hand-owned; argument checks     |
| `src/null-arguments.txt`          | Arguments whose schema takes `null`                               |
| `src/running-task-next.txt`       | The `next` text of a running task                                 |
| `src/tools/`                      | The handlers: threads, tasks, projects and environment            |
| `src/view.rs`                     | Engine rows shaped as the tool results                            |
| `tools.implemented`               | The tools we serve, one per line                                  |
| `src/outside-hidden.txt`          | Tools that act as the calling thread, hidden from outside clients |
| `src/peers.rs`                    | Linked environments: forwarding, the fence, the link tools        |
| `src/linked-targets.txt`, `src/links-hidden.txt`, `src/preference-defaults.json` | Tools that run in a linked environment, tools hidden while links are off, T3's preference defaults |
| `src/subagent-hidden.txt`         | Tools hidden from delegated children (the PR watch tools)         |
| `fixtures/ts-tools-list.json`     | A live T3 server's `tools/list` (42 tools, outside caller)        |
| `fixtures/t3-tool-names.txt`      | Every tool `apps/server` registers                                |

The route is `crates/conn-server/src/routes/mcp.rs`; `serve.rs` builds the service.

## Transport

Measured on a live T3 server at the pinned commit (`tools/mcp-client.mjs` drives both servers).

- One endpoint, `POST /mcp`, protocol **2025-06-18**. Any `initialize` version gets 2025-06-18,
  as the T3 server answers. The T3 server also serves sessionless 2026-07-28; no T3 caller uses it.
- **Sessions:** `initialize` returns `Mcp-Session-Id`. Every later request names it: missing →
  400 with JSON-RPC `-32600` (`MCP-Session-Id header is required…`), unknown → 404, `DELETE` → 204. Ours are bound to the credential that opened them, capped at 256, idle after 24 h.
- Replies use JSON and a `mcp-protocol-version` header. A successful `tool_search` with
  matches sends SSE: `notifications/tools/list_changed` before the result. Notifications get
  202. `GET` is 405 (`allow: POST, DELETE`).
- Checks in the T3 order: auth 401, an `Origin` header 403, a content type other than JSON 415,
  an `Accept` without both `application/json` and `text/event-stream` 406, a bad body `-32700`,
  a JSON-RPC batch 400, an unknown `mcp-protocol-version` 400 (`-32022`).
- Methods: `initialize`, `ping`, `tools/list`, `tools/call`, `logging/setLevel`; others `-32601`.
  `tools/list` is not paged. A deferred client lists four direct tools plus its search results.
- **Old names.** The server is `conn` and its tools are `conn_*` (they were `t3-code` and
  `t3_*`). Until the next release, `tools/call` still takes a `t3_*` name and runs its `conn_*`
  tool (`legacy_tool_name` in `transport.rs`); `tools/list` and `tool_search` show only the new names.
- `tools/call`: success is `{content: [text JSON], structuredContent, isError: false}`; a tool
  failure is `{content: [text OrchestratorMcpFailure JSON], isError: true}`; an unknown tool,
  an undeclared argument, a missing key, or a wrong type is JSON-RPC `-32602`
  (`Invalid parameters for tool 'X': Unknown argument "y". Accepted arguments: …`). `null` for an
  optional argument counts as omitted, unless its schema takes `null` (`src/null-arguments.txt`,
  such as `conn_queue`'s `beforeRunId`). Type, length, range and literal failures use Effect's
  words: `Expected string` (`| null` for an optional field), `Expected a value with a length of
  at most 4000`, `Expected a value between 1 and 100`, `Expected an integer`, `Expected "a" |
  "b"`; parity checks each against the T3 server. String lengths count UTF-16 units.
  `environmentId` naming another environment runs the tool there (see "Linked
  environments"); with linked environments off it is `capability_denied`, as in T3.

## Auth

| Caller            | How it authenticates                                                                             | Scope                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| Agent in a thread | `Authorization: Bearer <token>` from `McpService::issue_thread_credential`                       | Acts as its thread: default target, modes capped at the thread's |
| MCP OAuth client  | A session from `/oauth/mcp/*` (another environment's peer link)                                  | Its approved access, narrowed by `T3-Mode-Limit`; a peer link is fenced below full access |
| Outside client    | An environment bearer session (paired device, `t3 auth session issue`) with `orchestration:read` | `orchestration:operate`: any runtime mode; else read-only        |

- Agent tokens: 32 random bytes, hex, stored as SHA-256 per provider session; valid while used
  at least once in 24 h (`touch_thread` renews); revoked per thread or provider session; at
  most 1024. This is `McpSessionRegistry.ts`.
- **Differs from the T3 server.** There an outside caller needs an MCP OAuth client token,
  and an environment session is refused with 401. The Conn Server serves MCP OAuth for peer
  links (register, a `pairing-code` decision, the token; no browser approval page), and still
  takes an environment session: Orbit's Swamp driver authenticates with an `Orbit Swamp`
  session from `t3 auth session issue`; a session that may already drive threads over `/ws`
  gains nothing new on `/mcp`. `T3-Sender-Thread` is read, not stored (no `linkedSender`).
- Write tools check the caller as `McpToolAccess.ts` does (`tools/mod.rs`, `writing_caller` and
  `writes_threads`). A read-only client is refused. A thread caller must still be live: its
  thread exists, is not archived, is on the credential's provider instance, and has an active
  run or a pending background subagent of that instance (`parent_not_active` otherwise). Every
  target thread other than the caller's own may not run in broader modes than the caller.
  `conn_thread_launch` takes the live check; `send`, `interrupt`, `update`, `organize`, the
  `respond` action of `conn_pending_request`, the write actions of `conn_queue` and a model change
  in `conn_thread_configure` take both; `delegate_task`, `task_status`, `task_cancel`,
  `send_to_user` and `conn_background_wait` act as the caller and take the live check. Reads take neither. The engine records no
  background tasks yet, so the background-subagent exception never applies today.
- 401 carries `www-authenticate: Bearer` and no `resource_metadata`, so no agent starts a
  browser sign-in that this server cannot finish.

## Tools

The T3 server registers 87 tools. Context filters: `tool_search` is listed
only to clients that send `t3-tool-exposure: deferred`; `conn_environment_link(s)`/`unlink` are
hidden while linked environments are off; `watch_pull_request`/`unwatch_pull_request` are hidden
from delegated children. Preview, device and panel tools are listed to everyone and fail without
the capability.

Served tool definitions are copies of `apps/server`'s, hand-owned since upstream T3 Code
`05e3674636`; files listed above were generated until then. Each served tool has a unit test.

Where they differ, because the engine does not do it yet:

- The pull request link tools (`tools/pull_requests.rs`) read a project's `repositoryIdentity`,
  which this engine does not resolve yet (T3's `RepositoryIdentityResolver`). A target named by
  `repository` and `number` without `host` therefore fails with "This thread's project has no
  recognised remote", where T3 uses the project's remote. URL targets and targets with a host
  answer as T3's.

- `conn_thread_send` maps its modes as `ThreadManagementService` does (`auto` steers a running
  turn, else starts; `queue`, `steer`, `restart`). `freshContext` starts a new provider session and never steers.
- `conn_thread_launch`: `root`, `existing_worktree` and `worktree` (the engine makes the worktree
  through the server's host before the thread exists). No
  `scratch`, no attachments on launch (the three attachment tools are served). The thread
  is recorded as `createdBy: user` (the engine's `launch` sets it). Without `modelSelection`
  a client gets the first ready provider's first model.
- `conn_thread_wait` ends on `waiting` too, as Orbit's driver expects; no restart chains, since the
  engine ends a run on restart.
- `conn_thread_update`: `rename` only.
- `conn_thread_search` follows `searchThreads` (`ThreadSearch.ts`): title hits among the
  project's active listed threads, matched as `scoreThreadSearch` matches them. Every word must
  sit in some field: the title (inside a word too, from four characters), a visible PR's number
  or one of the newest three PR titles, the branch without the worktree prefix, or the project's
  name. When no word is in the title, one field must explain the words left after the project's
  name (`matchHint`), so "lakebed #7483" finds a thread of project Lakebed linked to #7483.
  `owner/repo#N`, a PR URL and the thread id match by `matchReference`'s rule. The query folds
  as `foldSearchQuery` (wrapping quotes, NFC, case and accents), and so do the fields. Then
  message hits from the engine's index (one per thread, outside the title hits), with a fifth of
  the slots kept for messages. Not ported: typos and joined words ("vscode" for "VS Code"),
  T3's title scoring and message ranking (`rankMessageMatches`, `compareHits`). Ours orders titles by activity and takes each thread's newest message hit;
  T3 takes the best match, then the user's words. Parity compares titles and sources in order
  for three queries on one thread, so this gap is not covered there.
- `conn_thread_organize`: the own agent's settle mid-turn waits in the background for the run
  (`settleAfterRun`, 24 h, at most one wait per thread). It does not check T3's "a watch
  started after the request keeps the thread active".
- Delegation: `delegate_task` dispatches the engine's `delegated_task.request`, which makes the
  child (lineage `subagent`) and wakes the parent (`always`; `settled_only` for `mode: wait`,
  upgraded when the wait gives up). Task ids are `node:delegated-task:<commandId>`.
  `isolation: worktree` (T3 `OrchestratorMcpService.delegate`): the tool resolves the parent
  checkout's `HEAD` (refused with T3's texts when there is none, or when the project root lacks
  that commit), and sends `workspaceStrategy {type: worktree, baseRef: <sha>}`. The engine
  makes the child's worktree on a temporary `t3/<8 hex>` branch before the command commits,
  binds the child thread to it, and removes it again when the command is refused or was
  already accepted. Then the project's `runOnWorktreeCreate` script starts in the child's
  terminal, as the worktree handoff starts it. Not as T3: the script does not hold the child
  back, and the branch keeps its temporary name (no generated name, as in a worktree launch).
  Remote targets: see "Linked environments".
- `orchestrator_capabilities`: no option descriptors, favourites or model preferences.
- `send_to_user` stores nothing, as in T3: the provider records the call as a `dynamic_tool`
  item, and the client shows its `sentMessage`. Our engine sends tool items whole (no wire
  projection, no bounded history yet), so the item reaches the client with its output.
- Results keep the TS keys; serde_json sorts keys, so the `text` copy orders them differently.
- Device tools (`tools/devices.rs`): the logic is `conn_devices::tool_api`; a thread has the
  `device` capability when its provider session started with device support and agent access
  on, as T3 grants it.

A tool we do not serve is not listed: an unknown tool is `-32602 Tool 'x' not found`, as the T3
server answers a hidden one.

### All 87 tools

"Rule" is the access rule in `McpToolAccess.ts`. "Named" says which text we send to an agent
names the tool: **O** the orchestration text (`instructions.txt`, Claude and Codex), **C**
Claude's own texts (`claude-instructions.txt`), **B** Codex's browser text (sent by default),
**D** Codex's device text (sent only with device tools), **P** the pull request text (Claude and
Codex). `preview_*` in **O** names all 13 preview tools.

| Tool | State | Rule | Needs | Named |
| --- | --- | --- | --- | --- |
| `orchestrator_capabilities` | served | reads | | O |
| `delegate_task` | served | actsAsCaller | | O |
| `task_status` | served | actsAsCaller | | O |
| `task_cancel` | served | actsAsCaller | | O |
| `conn_thread_list` | served | reads | | |
| `conn_thread_read` | served | reads | | O |
| `conn_thread_update` | served | writesThreads | | |
| `conn_thread_send` | served | afterForwarding(writesThreads) | | O |
| `conn_thread_wait` | served | reads | | |
| `conn_thread_interrupt` | served | writesThreads | | O |
| `conn_thread_search` | served | reads | | |
| `conn_thread_launch` | served | startsThreads | | O |
| `conn_pending_request` | served | either(reads, writesThreads) | | |
| `conn_thread_organize` | served (new) | writesThreads | | O |
| `conn_queue` | served (new) | either(reads, writesThreads) | | |
| `conn_thread_configure` | served (new) | either(reads, writesThreads) | | |
| `send_to_user` | served (new) | actsAsCaller | | C |
| `conn_project_list` | served | reads | | |
| `conn_project_read` | served | reads | | |
| `conn_environment_read` | served | reads | | |
| `create_threads` | served | actsAsCaller | top-level creation and parent timeline, with receipt replay | O |
| `conn_project_create` | served | writesEnvironment | nothing new: the engine's `projects.createNew` / `projects.mutate` | |
| `conn_project_update` | served | writesEnvironment | nothing new: `projects.mutate` | |
| `conn_project_delete` | served | writesEnvironment | nothing new: `projects.mutate` | |
| `conn_worktree_status` | served | readsAsCaller | thread binding and project defaults | |
| `conn_worktree_list` | served | reads (needs the `worktree` capability) | shared git refs, with project-root fallback for removed worktrees | |
| `conn_attachment_prepare_upload` | served | writes | shared client upload store; caller owns pending uploads | |
| `conn_attachment_discard` | served | writes | only the preparing caller may discard a pending upload | |
| `conn_thread_send_attachments` | served | writesThreads | canonical references and the engine attachment claims | |
| `conn_environment_preferences_update` | served (peer links) | writesEnvironment |  |  |
| `tool_search` | served | readsAsCaller | lists the four direct tools plus searched tools to deferred clients; at most 10 matches and 256 provider sessions | |
| `conn_thread_transfer` | served | either(reads, writesThreads) | engine: `thread.fork`, `thread.merge_back`, context transfers | |
| `conn_worktree_handoff` | served | actsAsCaller | guarded binding, continuation, session detach and setup terminal | |
| `conn_workflow_stop` | served | writesThreads | same workflow Stop as the client RPC | |
| `conn_background_wait` | served (new) | actsAsCaller | | C |
| `link_pull_request` | served (part 4) | writesWithCapability | | P |
| `link_pull_requests` | served (part 4) | writesWithCapability | | P |
| `unlink_pull_request` | served (part 4) | writesWithCapability | | |
| `unlink_pull_requests` | served (part 4) | writesWithCapability | | |
| `list_thread_pull_requests` | served (part 4) | reads | | |
| `watch_pull_request` | served (new) | writesThreads | hidden from delegated children | P |
| `unwatch_pull_request` | served (new) | writesThreads | hidden from delegated children | P |
| `write_pull_request_guides` | served (new) | writesWithCapability | the panel's guide writer (`guide_writer.rs`) | |
| `read_pull_request_guide` | served (new) | reads | the panel's stored guide | |
| `schedule_task` | served | either(writesEnvironment, writes) | | O |
| `list_scheduled_tasks` | served | reads | | |
| `delete_scheduled_task` | served | writes | | |
| `run_scheduled_task_now` | served | writesEnvironment | | |
| `preview_status` | not served | readsAsCaller | desktop client: previews | O, B |
| `preview_open` | not served | actsAsCaller | desktop client: previews | O, B |
| `preview_navigate`, `preview_resize`, `preview_set_appearance`, `preview_act`, `preview_evaluate`, `preview_dialog`, `preview_cdp_endpoint`, `preview_recording_start`, `preview_recording_stop` (9) | not served | actsAsCaller | desktop client: previews | O |
| `preview_snapshot`, `preview_wait_for` (2) | not served | readsAsCaller | desktop client: previews | O |
| `conn_preview_list` | not served | readsAsCaller | desktop client: previews | |
| `conn_preview_close` | not served | actsAsCaller | desktop client: previews | |
| `device_list` | served | readsAsCaller | `conn-devices` | D |
| `device_open` | served | actsAsCaller | `conn-devices` | D |
| `device_screenshot` | served | readsAsCaller | `conn-devices` | D |
| `device_close` | served | actsAsCaller | `conn-devices` | |
| `panel_open` | served | actsAsCaller | desktop client: panels | |
| `database_query` | served | actsAsCaller | desktop client: panels (the database panel) | |
| `mcp_connect` | not served | actsAsCaller | desktop client: panels (the MCP panel) | |
| `mcp_call` | not served | actsAsCaller | desktop client: panels (the MCP panel) | |
| `html_preview` | not served | readsAsCaller | server: HTML renders (`HtmlRender`) | O |
| `html_render` | served | actsAsCaller | `conn-files::html` publication | O |
| `annotations_list` | served | readsAsCaller | | |
| `annotations_claim` | served | actsAsCaller | | |
| `annotations_complete` | served | actsAsCaller | | |
| `annotations_release` | served | actsAsCaller | | |
| `request_credentials` | served | readsAsCaller | server: credentials | |
| `fill_credential` | served (test logins; no subdomain matching) | actsAsCaller | server: credentials | |
| `save_test_login` | served | actsAsCaller | server: credentials (test logins) | |
| `request_secret` | served | actsAsCaller | server: secret requests | O |
| `conn_environment_links` | served (peer links) | reads |  | O |
| `conn_environment_link` | served (peer links) | writesEnvironment |  | O |
| `conn_environment_unlink` | served (peer links) | writesEnvironment |  |  |
| `conn_theme_read` | not served | reads | server: themes | |
| `conn_theme_set` | not served | writesEnvironment | server: themes | |
| `conn_project_clone` | served (without `projectClone.*` tracking) | writesEnvironment | server: project clone tracking (`ProjectCloneTracker`, source control repositories) | |

## Linked environments

`src/peers.rs`, on the server's peer links (`conn-server/src/peers.rs`, through the `Peers`
port). Reference: `PeerForwarding.ts`, `McpToolAccess.routed`, the link handlers.

- A tool listed in `src/linked-targets.txt` (generated: its `environmentId` is
  `OrchestratorMcpEnvironmentTarget`) runs in the environment `environmentId` names. Its
  access rule checks the caller here (reads nothing; writes a live writing caller; environment
  writes full access), then the call goes with the caller's limits (`T3-Mode-Limit`), its
  thread (`T3-Sender-Thread`), a retry key scoped to the caller (`fwd:<sha256>`) and a wait
  cut to 45 s. A mode above the link's access is refused here; attachments cannot go.
- The peer's refusal keeps its own code; transport failures read "The linked environment
  stopped answering."
- A local `conn_thread_launch` keeps `delegatedFrom` only for a linked client or an agent
  naming its own thread in this environment. It requires string `environmentId`, `threadId`
  and `title`, drops malformed metadata and removes extra fields. The engine validates the
  same shape before persisting `thread.created`, so shell and thread streams stay readable.
- The fence (`linkOrigin.ts`): a peer link's launches carry its session as `linkOrigin`;
  below full access it may change only threads with that origin, and may not change the
  environment's links, settings or scheduled tasks. Work a link started never uses this
  environment's links.
- `conn_environment_links`, `conn_environment_link` (a card; returns `pending` at once) and
  `conn_environment_unlink` are hidden while links are off (`src/links-hidden.txt`).
  `conn_environment_preferences_update` patches the settings; `conn_environment_read` reports them
  over T3's defaults (`src/preference-defaults.json`).
- Remote delegation (`src/remote_tasks.rs`, T3's `RemoteDelegation.ts`): `delegate_task` with
  `target.environmentId` launches the child there with `conn_thread_launch` (`delegatedFrom`
  names the parent) and records the task here with the engine's internal
  `delegated_task.remote.request` (no child thread). A follower per open task waits on the
  thread there (`conn_thread_wait`, `untilDelegatedWorkSettled`, 45 s steps raced against the
  task ending here), reads its last reply (`conn_thread_read`) and completes the task
  (`delegated_task.remote.complete`), which wakes the parent as a local child does.
  `task_status` and `task_cancel` read and stop remote tasks; a Stop of the parent, or a
  cancel, stops the thread there, and the follower carries an unsent stop across restarts.
  A forwarded `conn_thread_send` that started or queued a run on a finished task's thread is a
  follow-up: a new task here, whose `taskId` the send returns (`RemoteDelegation.followUp`).
  At most 1,024 followers run at once.

`tools.implemented` is the served set. `agent_texts_name_only_known_unserved_tools` checks
which unserved tools the agent instructions mention.

**`conn_background_wait`** (`tools/background.rs`; T3: `toolkits/orchestrator/handlers.ts`,
`ThreadManagementService.awaitBackgroundTasks`): `actsAsCaller`, so a live thread caller only.
`taskIds` holds 1 to 20 strings, each trimmed as JavaScript trims; a blank one is `-32602`
(`Expected a non-blank string` at its index). `waiting` defaults to `true`. The engine
(`Engine::await_background_tasks`) asks the live session of the caller's active provider
thread, with a 15 s limit; Claude marks (or clears) the ids on its roster and reports it, so
the thread stays Working. The answer is `{matched, unmatched}`: matched ids once each, the
others in the given order. Refusals, with T3's messages: no live session `orchestration_error`
(`unavailable`); a provider without a roster (Codex, Grok) `invalid_request`
(`unsupported`); marking that matches nothing `invalid_request` (`unmatched`); a provider
failure or timeout `orchestration_error` (`failed`). Clearing that matches nothing succeeds.

### What each caller may do with the new tools

| Tool | Thread caller (agent) | Session with `orchestration:operate` | Read-only session |
| --- | --- | --- | --- |
| `send_to_user` | while live | refused: `thread_credential_required` | refused: `thread_credential_required` |
| `conn_background_wait` | while live; only its own thread's tasks | refused: `thread_credential_required` | refused: `thread_credential_required` |
| `conn_thread_organize` | while live; other threads only within its modes; its own settle mid-turn waits for the turn | any thread | refused: `capability_denied` |
| `conn_queue` | `list`, `read` always; writes while live, other threads within its modes | any thread | `list`, `read` |
| `conn_thread_configure` | read always; set while live, other threads within its modes | any thread | read |

To serve one: add its name to `tools.implemented`, its definition to `src/catalog.jsonl`, a handler in
`src/tools/` and its name to `HANDLED`; the tests check both lists agree. Strike it from
`NAMED_NOT_SERVED` in `src/tests.rs` if a text names it.

## What Orbit needs

From Orbit `origin/main` at `77f6bf5c22` (read by ref; the local checkout is older).

- **MCP (planned Swamp `t3` driver)** — `docs/reference/development-containers.md`, "Swamp drives
  T3": `POST <url>/mcp`, `Authorization: Bearer <Orbit Swamp session>`; `conn_project_list` (the
  project at `/srv/workspace`); `conn_thread_launch` (`projectId, title, message, modelSelection
  {instanceId, model, options:{effort}}, runtimeMode: full-access, interactionMode: default,
  workspaceStrategy:{type: root}, clientRequestId: operation-<id>`); `conn_thread_send`
  (`threadId, message, mode: queue, clientRequestId`); `conn_thread_wait` (`threadId, runId,
  timeoutMs`); `conn_pending_request` (`action: read`); `conn_thread_read` (`view: activity`,
  `afterPosition`); `conn_thread_interrupt` (`threadId, runId`). A retried launch or send with the
  same `clientRequestId` and session must return the same run. No code calls `/mcp` yet.
- **WebSocket** — `swamp/extensions/behaviors/operations/conn-revocation/read_sessions.ts:22-76`:
  `/ws?orchestrationProtocol=2` with a bearer header, `subscribeAuthAccess`, first snapshot only.
  Planned (doc): `/api/auth/websocket-ticket`, `orchestration.getThreadProjection`,
  `orchestration.forceStopThread`.
- **HTTP** — `GET /.well-known/t3/environment` (readiness, 30 × 1 s, `instance-container-phase.yml:866`;
  `HttpT3ServerClient.php:56`); `GET /api/auth/session` (`:72`, `instance-container-phase.yml:922`);
  `POST /api/auth/pairing-token` with `{label, scopes}` (`workflow-operation-conn-pairing-create.yaml:86`);
  `POST /api/auth/clients/revoke` and `/api/auth/pairing-links/revoke` (`workflow-operation-conn-pairing-revoke.yaml:148,197`).
- **CLI** — `t3 project add /srv/workspace --title <t>` (stdout: the project id only,
  `instance-container-phase.yml:893`); `t3 auth session issue --label "Orbit Gateway"|"Orbit Swamp"
  --token-only` (stdout: the token only, `:917`).
- **Start** — `t3 serve --host=0.0.0.0 --port=3773 --no-browser` as `agent`, state in
  `~/.t3/userdata`, `settings.json` merged with `linkedEnvironmentsEnabled: true`
  (`apps/gateway/app/Domain/Instances/InstanceImage.php`, `InstanceContainer.php:291,304`).

## The SDK or our own

Measured 2026-11-13 against `rmcp` 3.10.0, the official SDK (released 2026-11-12, 28 M recent
downloads; protocols 2024-11-05 to 2026-07-28; a tower `StreamableHttpService` that fits axum and
a one-thread runtime). Both builds serve the same handlers; only the transport differs (the SDK
build is commit `35cfdba72b`). macOS arm64, release profile, `ps` RSS and `footprint`:

| Build         | Binary  | Idle            | 1 session    | +100 sessions |
| ------------- | ------- | --------------- | ------------ | ------------- |
| Before `/mcp` | 5.02 MB | 4.8 MB / 2.0 MB | —            | —             |
| Ours          | 5.31 MB | 4.9 MB / 2.1 MB | 5.7 / 2.6 MB | 6.5 / 3.4 MB  |
| `rmcp`        | 6.24 MB | 5.2 MB / 2.0 MB | 7.5 / 3.8 MB | 18.8 / 15 MB  |

`rmcp` brings 29 crates of its own (futures, schemars, chrono, tracing, tokio-util, uuid, ...), 0.94 MB, and
about 0.12 MB per open session: each session runs a worker task with its own channels until 5
idle minutes pass. Agents keep a session per CLI process and Swamp may open one per step, so that
is the cost that grows. It also always answers over SSE. Ours is about 300 lines (`transport.rs`,
`sessions.rs`). We keep ours. Revisit when T3 moves to a protocol revision we do not serve;
`35cfdba72b` shows the SDK wiring.

## Checks and drift

- `cargo test -p conn-mcp` (offline, the engine's fake provider): the transport statuses; Swamp's
  flow including idempotent launch and send; read-only clients; an agent's credential, its
  delegated task and its wake; every result checked against the tool's TS `outputSchema`; the
  catalog equal to `fixtures/ts-tools-list.json`; bounded credentials and sessions.
- Upstream changes to the T3 toolkits reach the audit's report through
  `tools/upkeep/followed-files.txt`; port them by hand.

## Agent wiring

`McpService::issue_thread_credential(ThreadCredentialRequest { thread_id, provider_instance_id,
subagent })` returns an `McpServerEntry { url, authorization, .. }` for one provider session:

- Claude: `entry.claude_server()` is the `mcpServers["conn"]` value (`type: http`, `url`,
  `headers.Authorization`, `timeout` 65 min); `entry.claude_mcp_config()` is the whole
  `--mcp-config` JSON. Pre-approve `mcp__conn__*` as the T3 adapter does.
- Codex: the provider writes `mcp_servers.conn` (wait tool disabled) and
  `mcp_servers.conn-direct` (only `conn_thread_wait`, out of code mode) into its thread
  config (`conn-provider-codex/src/launch.rs`).
- Call `revoke_provider_session` when the session ends and `touch_thread` when a turn starts.

`crates/conn-server/examples/mcp_agent.rs` proves it: it serves one thread and writes that
thread's `--mcp-config`, and `claude -p --model claude-haiku-5-5 --strict-mcp-config
--mcp-config <file>` listed threads, launched one and waited for it.


## Pull request watches and guides

`watch_pull_request` and `unwatch_pull_request` follow `PullRequestWatchService.setWatching`:
the writer checks, the thread, the target, the subagent and merged refusals, then an
uncached `summary` through the server's GitHub panel (`McpConfig::pull_requests`), then the
engine's `thread.pull-request.watch`. Only a `PullRequestUnavailableError` from the host
refuses the watch, with its message; other host failures leave the watch to recover. Both
tools are hidden from delegated children (`src/subagent-hidden.txt`).
`read_pull_request_guide` follows the toolkit's `locateAll`: the panel names the project that
checks out the repository (`locateProject`), and the stored guide comes from the panel's
`reviewGuide`. `write_pull_request_guides` locates each target the same way and asks the
panel's `generateReviewGuide`, four at a time; each target fails alone. The watch loop that wakes the thread is the
server's (`conn-server/src/methods/pull_requests/watches.rs`).

Nested array elements are type-checked field by field (`catalog::check_arguments`), as
Effect decodes `create_threads`' `threads`.

## HTML rendering

`html_render` publishes a finished page to the calling thread. It is hidden from outside
clients and checks that the caller still owns a live run. Plan mode may pass inline HTML;
only full-access threads may pass a file path. The files service prepares the page and saves
its attachment. The result is the normal client render reference and T3's success message.
No preview capability is advertised. `html_preview` and the browser tools remain unserved.

## Secret requests and panels

Secret-provider reference answers are not advertised. Browser URLs and tab ids fail with
`capability_denied`: they need the desktop preview relay and current-tab pinning, which are
not served. [conn-features](../conn-features/README.md#secret-requests-and-panels) lists the
secret and panel bounds that differ from T3.
`mcp_call` and `mcp_connect` go through the same panel broker, with T3's 90-second action
timeout.

## Test logins and database panel

`save_test_login` and `request_credentials` use the shared test-login store. They return
metadata only. They are hidden from outside clients; saving requires a live calling
thread, while listing also works after its run ends. Both require the session’s `preview`
capability, captured from global or project “Agent browser access” at session start.
`fill_credential` and the site credential RPCs remain unserved until the desktop preview relay exists.

`database_query` sends the SQL and connection name to the existing desktop panel broker,
waits up to 90 seconds, and returns the desktop's result with `shownOn`. The desktop owns
read-only enforcement, query limits and the 20-row preview, as in T3. The Linux server
opens no database connection and needs no database driver. No desktop means a clear error.
