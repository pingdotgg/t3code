# Effect services

## Where a feature lives

Follow a related handler to the service that owns the behavior (for example, in `project/`,
`workspace/`, `git/` or `provider/`). Extend that service. Add one only when none fits.
Logic inside a WebSocket handler is out of reach for MCP, scheduled tasks and the CLI, and
needs a socket to test.

- A transport decodes input, calls one service method and maps typed errors. See
  `projectsCreateNew` in [ws.ts](../../apps/server/src/ws.ts).
- The service owns I/O, naming decisions, dispatch, retries and rollback. Keep pure formatting
  and parsing in nearby functions.
- [Authorization](../../apps/server/src/auth/RpcAuthorization.ts) and
  [instrumentation](../../apps/server/src/observability/RpcInstrumentation.ts) run in group
  middleware. Add per-call context with `Effect.annotateCurrentSpan`. Handlers add no request
  metrics or spans.

## Shape of a service module

Follow [T3ProjectFileLoader](../../apps/server/src/project/T3ProjectFileLoader.ts). Keep imports,
errors and schemas, the `Context.Service` tag with inline interface, `make` and `layer` in one
module, in that order.

- **Imports.** Import Effect modules as namespaces from their subpaths:
  `import * as Effect from "effect/Effect"`, never `import { Effect } from "effect"`. Consumers use
  a service module the same way: `import * as Foo from "./Foo.ts"`, then `yield* Foo.Foo` and
  `Foo.layer`. Never `import { layer as fooLayer }`. Named imports are fine for
  `@t3tools/contracts/*` modules and for modules used only for a pure helper, error, schema, config value, or
  type. A barrel exposes a whole service module as `export * as TokenStore from "./tokenStore.ts"`,
  not as renamed `make` and `layer` exports.
- **Interface.** No standalone `FooShape`; name the type `Foo["Service"]`.
- **Dependencies** come from the environment (`yield* FileSystem.FileSystem`), never as parameters
  to `make`, so the types of `make` and `layer` show what they need. Never hide one in a module
  global, a closure over a singleton, or a `Layer.succeed` that calls runtime-backed or imperative
  APIs. Tests may pass service instances directly. Configuration, immutable values, and deliberate
  callbacks are fine as parameters; they aren't services.
- **`make`** exists when the module owns construction and stays private unless another module
  imports it. Knip fails CI on an unused export. Don't write `make = Effect.succeed(...)` to force
  `Layer.effect`; use the constructor that fits, like `Layer.succeed` or `Layer.sync`.
- **Names.** A module named for its implementation uses plain `make` and `layer`
  ([`NodePtyAdapter.ts`](../../apps/server/src/terminal/NodePtyAdapter.ts)). A port module that also
  holds implementations names them, like `makeCloudflaredRelayClient` and `layerCloudflared`.
- **Moves.** Moving a service deletes the old files and updates every consumer, including
  orchestration, MCP, tests, and integration harnesses. No re-export shims.
- **Tests** exercise behavior through the service, with test layers only for external dependencies.
  Don't mock the logic under test.

## Effect functions and tracing

Use `Effect.fn("Service.operation")` for reusable functions and I/O. Only the named form creates
a span. Reserve `Effect.gen` for inline programs and layer construction.

Prefer one span around a loop. For streaming responses, avoid a span per chunk.
Use `Effect.fnUntraced` for hot loops or helpers sharing a span and explain why nearby.
Move existing span names and options into `Effect.fn` and annotate the current span for
argument-dependent attributes. Keep an explicit `withSpan` inside an untraced function when an
outer tracer override must cover span creation.

Pass effect combinators after the generator body. A transform that needs the function's input
receives it after the effect. Use `Effect.fn.Return<A, E, R>` when the generator needs an explicit
return type, and preserve generic parameters, laziness, scope, and interruption behavior.

## Runtime boundaries

`ManagedRuntime.make`, `runPromise`, and `runPromiseExit` belong at application and framework
boundaries: React, native callbacks, the CLI, HTTP adapters. Never in a domain service, repository,
persistence code, or service constructor. A named adapter may bridge a service into a Promise API,
but no Effect service depends on it.

Compose a shared resource once in an application-owned layer and provide its context to integration
runtimes. Don't create a managed or Atom runtime per feature to hand it out. When acquisition can
fail and callers need a fallback, keep the failure typed: an error on the operation or an explicit
optional-service layer. Don't route around the layer with an imperative runtime.

## Errors

- **Attributes.** Failures are `Schema.TaggedError` classes with structured attributes: the
  operation or stage, the resource path or entity id, a normalized category or status. The message
  is fixed or built from those attributes, never from `cause`, `cause.message`, or a stringified
  defect. No `detail` field that copies `cause.message`.
- **Cause.** An error that wraps a failure keeps the immediate underlying error as `cause`; make it
  required when every construction wraps one. Validation and domain errors with nothing underneath
  have none.
- **Safe values.** Attributes and log annotations stay bounded: no raw payloads, command arguments
  or output, signed URLs, credentials, query strings, or arbitrary defect text. The exact value
  lives only in `cause`. Expose a category, length, count, or a URL's protocol and host instead.
  `DeviceBootError.diagnostics` is a deliberate exception: authorized device users and agents
  need the device hub's launch command and failure text to diagnose host setup. It is capped at
  2,000 characters and included in the error message. So is GitLab's API reply in
  `GitLabCliCommandError`: without it users cannot tell what GitLab refused. Only the reply is taken
  from glab's stderr, capped, and dropped whole when it may hold a URL or credential. Other service
  errors keep the rule above.
- **Translation.** Construct the error where the failure happens, and map it to a transport error
  only in the transport. A translation boundary passes through domain errors already in the target
  channel and wraps only unknown or lower-level failures. Map each failure where its context is
  known; don't wrap a whole pipeline in one generic error.
- **Discriminators.** Don't encode one distinction twice, as a specific tag and a single-value
  `operation`, `reason`, `kind`, or `phase` literal. Split classes when the distinction drives
  control flow or the user-facing message; a field that only helps diagnostics stays a field. A
  message that reaches HTTP, RPC, persisted state, or the UI is behavior, and a refactor keeps it.
- **Mappers.** Don't write a helper that only does `(...args) => new SomeError({ ...args })`. Keep
  a mapper only when it normalizes, passes domain errors through, or adds context. A mapper that
  belongs to the target error is a static factory on that class.
- **Predicates** are exported directly as `export const isFoo = Schema.is(Foo)`, not a function
  wrapping a private `Schema.is`.
- **Catching.** Catch known tags with `Effect.catchTags({ ... })`, even for one tag, not `catchTag`
  or `catchIf` with a schema predicate. `Effect.catch` is for handling the whole channel; `catchIf`
  is for structural checks like a platform error code.

## Before you push

Check that MCP and scheduled tasks can reach the capability where intended.
Explain each lint, type-checker or LSP suppression with a `-- reason` suffix or a comment above it.
[Effect Service Conventions](../../.macroscope/check-run-agents/effect-service-conventions.md)
reviews changed lines against these rules.
