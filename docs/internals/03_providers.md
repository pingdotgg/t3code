# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

## Identity and integration shape

- **App IDs are primary; provider IDs are refs.** Never match native provider IDs globally without
  provider/session/thread scope, and never let child provider turn completions close a parent run.
- **Route by provider instance, not driver kind.** Session state, catalogs, and credentials belong
  to a provider instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/providers-acp.md) and local ACP commands follow the ACP specification
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapter` adapters are only for non-ACP protocols.
- **Package boundaries.** Providers live in `packages/provider-<name>` (see
  [Pi](../../packages/provider-pi) as reference). Server code imports only
  `@t3tools/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`. Client definitions (`./client`) must stay browser- and
  React Native-safe.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation and user-hosted HTTP quota sources, are welcome.

A misleading permission guarantee in T3 is a T3 bug. Correct the shared behavior so the capability
and permission claims match what the protocol can enforce.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in T3. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Bot tool fences are native or absent.** Declare `toolPolicy: native` only when the adapter keeps
  tools outside a bot's policy from the model and refuses any it still calls, and asks for every
  write even where the user's own provider settings would allow it. The bot's own runtime mode
  still decides which allowed calls run unasked, except that `bot.askEveryWrite` (any turn on a
  team bot but its owner's) turns off every unasked path, brain writes included. An operator's
  open write window (`bot.writeWindow`, `bots/BotWriteWindows.ts`) restores those paths per call,
  not per turn, because a window opens, runs out or ends mid-turn; the adapter must ask the store
  on each call and let it through only after the store has audited it. `bot.askerOperator` lifts
  only the shell and brain-folder fences; routine changes stay
  proposals, and NEVER_FOR_BOTS and the hard nos apply to every asker. Team bots require that fence,
  and personal bots use it wherever available. Without it, only a personal bot acting for its owner
  (T3, a verified owner DM, or its own routines) may run or delegate.
  A team bot's access list is enforced in `BotService.wake`, the one door every channel uses. The
  server sets `BotAsker.operator` there on every wake, from the list (or the verified owner),
  and never carries it over from the input. A list change therefore applies to the next wake.
  A bot's gateway token identifies the turn's asker, so the adapter must read the thread's MCP
  servers for every turn a person asks. Reusing the previous servers would act for the previous
  asker. Agent and provider follow-ups continue the earlier asker's work and may keep them. The
  token is minted per turn and cannot change mid-turn (the provider holds the header), so before
  each call to that server, and again after an approval wait, the adapter checks the session's
  `botGatewayTokenExpired` and refuses the call with a "retry" message; never pre-approve it.
  - **Codex app-server.** The bot equivalents of `exec_command`, `apply_patch`, `view_image`
    and `web_search` are `Bash`, `Edit` or `Write`, `Read` and `WebSearch`, respectively.
    The app-server exposes no general built-in allowlist. Attaching an MCP server registers
    resource tools such as `read_mcp_resource` that bypass the server's tool filters and
    approval requests even in a read-only sandbox. Host policy can skip a thread's hooks.
  - **Antigravity.** ACP permission requests are optional. Workspace reads (`Read`) can run
    without one, and the profile can attach servers beyond those in `session/new`. Filtering
    the client's server list and denying permission requests cannot enforce a bot's policy.
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Before a turn opens, even before the server has the send, clients show "Starting" only when the
  session is not live or reports a phase. A live session with no process reports `launch` while no
  turn is open; an open turn, even one being stopped, would read it as starting.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **A shared agent process carries nothing of one thread.** Threads of one Antigravity instance use
  one `agy` through [`SharedAcpProcess`](../../packages/provider-acp/src/server/SharedAcpProcess.ts),
  which gives each thread's runtime a connection that looks like a private child. Anything only one
  thread may see, such as its MCP credential, stays out of the process environment and reaches the
  commands of that thread's session instead. Share only an agent proven to keep the sessions of one
  process apart: MCP headers, working directory, cancel, and `session/close` ending the session's
  background work. `agy` keeps the MCP commands it starts until it exits, so a thread that needs one
  gets its own process.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **T3 MCP tools.** Inject the thread's authenticated MCP server so agents can reach T3 tools, and
  keep turns working if that server is unreachable.

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand. Drive new
adapter tests through `@t3tools/provider-testing/adapterHarness`, wire every `ProviderAdapter`
into `@t3tools/provider-testing/adapterContract` for shared lifecycle and fault conformance, and
reuse `@t3tools/provider-acp/testing` (`makeAcpContractDriver`, `AcpScript`) across ACP flavors
instead of copying runtime stubs or JSON-RPC frame builders.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after T3's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session. A detached server the agent started, such as a dev server or a database, also ends with the
  provider process (a shared one ends with its last thread), and no provider reports it. Check for a listening one before any optional
  process replacement.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures, and give sign-in failures a structured code
  (`authentication_failed`, `api_error_401`). Automatic provider failover
  ([ProviderFailover.ts](../../apps/server/src/provider/ProviderFailover.ts)) reads only the
  failure's class and code, never its text, so an unclassified limit never fails over.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); providers that compare
  canonical paths break if cwd handling disagrees.
