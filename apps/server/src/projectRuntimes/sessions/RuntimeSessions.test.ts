import { assert, it } from "@effect/vitest";
import {
  PROJECT_RUNTIME_PRESETS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeUnavailableError,
  type OrchestrationV2DomainEvent,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  type ProjectRuntimeTarget,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ProcessRunner } from "../../processRunner.ts";
import {
  ProjectRuntimeResolver,
  type ProjectRuntimeResolution,
} from "../ProjectRuntimeResolver.ts";
import { RuntimeService, type RuntimeProgressEvent, type RuntimeReady } from "../RuntimeService.ts";
import { RuntimeProviderUnsupportedError } from "./errors.ts";
import {
  keepProviderSessionId,
  make,
  prepareRuntimeSession,
  runtimeFailureTitle,
  withRuntimeMcpEndpoint,
  type RuntimeStartNotice,
  type RuntimeSessionsShape,
} from "./RuntimeSessions.ts";

const projectId = ProjectId.make("project-a");
const runtimeId = "dev" as ProjectRuntimeId;
const projectRoot = "/Users/me/w/app";
const runtime: ProjectRuntimeConfig = PROJECT_RUNTIME_PRESETS[0]!.runtime;
const target: ProjectRuntimeTarget = { projectId, runtimeId, projectRoot, runtime };
const claudeInstance = ProviderInstanceId.make("claude");

const withResolution = (resolution: ProjectRuntimeResolution) =>
  make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProjectRuntimeResolver)({ resolve: () => Effect.succeed(resolution) }),
        Layer.mock(RuntimeService)({}),
        Layer.mock(ProcessRunner)({}),
      ),
    ),
  );

const targetFor = (resolution: ProjectRuntimeResolution, driver: string) =>
  Effect.gen(function* () {
    const sessions = yield* withResolution(resolution);
    return yield* sessions.target({
      projectId,
      workspaceRoot: projectRoot,
      driver: ProviderDriverKind.make(driver),
      instanceId: claudeInstance,
    });
  });

const chosen = (config: ProjectRuntimeConfig = runtime): ProjectRuntimeResolution => ({
  kind: "runtime",
  source: "chosen",
  runtimeId,
  runtime: config,
});

it.effect("targets the project root for a Claude thread in a runtime", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* targetFor(chosen(), "claudeAgent"), target);
  }),
);

it.effect("does not target a runtime for a host project", () =>
  Effect.gen(function* () {
    assert.isUndefined(yield* targetFor({ kind: "host", source: "auto" }, "claudeAgent"));
  }),
);

it.effect("does not target a runtime whose routes leave agents out", () =>
  Effect.gen(function* () {
    const hostAgents = { ...runtime, routes: { agents: false } };
    assert.isUndefined(yield* targetFor(chosen(hostAgents), "claudeAgent"));
  }),
);

it.effect("refuses a provider that cannot run in a runtime", () =>
  Effect.gen(function* () {
    const error = yield* targetFor(chosen(), "cursor").pipe(Effect.flip);
    assert.instanceOf(error, RuntimeProviderUnsupportedError);
    assert.equal(error.code, "t3_runtime_provider_unsupported");
    assert.isTrue(
      error.message.startsWith(`Grok Build can't run in ${runtime.displayName}.`),
      error.message,
    );
  }),
);

it.effect("fails instead of falling back to the host when the runtime is missing", () =>
  Effect.gen(function* () {
    const error = yield* targetFor({ kind: "missing", runtimeId }, "claudeAgent").pipe(Effect.flip);
    assert.equal(error._tag, "RuntimeMissingError");
    assert.equal((error as { code: string }).code, "t3_runtime_missing");
  }),
);

const readyCalls = (input: { readonly fail?: boolean; readonly ready?: RuntimeReady } = {}) => {
  const calls: Array<string> = [];
  const extraPaths: Array<unknown> = [];
  const defaultHomes: Array<unknown> = [];
  const sessions = make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProjectRuntimeResolver)({}),
        Layer.mock(RuntimeService)({
          ensureReady: (ensure) => {
            calls.push("ensureReady");
            extraPaths.push(ensure.extraPaths);
            defaultHomes.push(ensure.defaultHome);
            return input.fail === true
              ? Effect.fail(
                  new RuntimeUnavailableError({
                    runtimeId,
                    displayName: runtime.displayName,
                    exitCode: 125,
                  }),
                )
              : (
                  ensure.onProgress?.({ _tag: "starting" } as RuntimeProgressEvent) ?? Effect.void
                ).pipe(Effect.as(input.ready ?? null));
          },
        }),
        Layer.mock(ProcessRunner)({}),
      ),
    ),
  );
  return { calls, extraPaths, defaultHomes, sessions };
};

const providerSessionId = ProviderSessionId.make("session-1");
const prepareInput = (
  sessions: RuntimeSessionsShape,
  calls: Array<string>,
  live: boolean,
  notice?: RuntimeStartNotice,
  runtimeTarget: ProjectRuntimeTarget = target,
  driver?: string,
) => ({
  runtimeSessions: sessions,
  providerSessions: {
    isLive: () => Effect.succeed(live),
    release: () => Effect.sync(() => void calls.push("release")),
  },
  policy: { runtime: runtimeTarget },
  projectId,
  providerSessionId,
  ...(notice === undefined ? {} : { notice }),
  ...(driver === undefined ? {} : { driver: ProviderDriverKind.make(driver) }),
});

it.effect("checks the runtime before a session that is not live", () =>
  Effect.gen(function* () {
    const { calls, extraPaths, sessions } = readyCalls();
    yield* prepareRuntimeSession(prepareInput(yield* sessions, calls, false));
    assert.deepEqual(calls, ["ensureReady"]);
    assert.deepEqual(extraPaths, [undefined]);
  }),
);

it.effect("checks a custom instance home is shared with the runtime", () =>
  Effect.gen(function* () {
    const { calls, extraPaths, defaultHomes, sessions } = readyCalls();
    const instanceHome = { label: "claudeHome" as const, hostPath: "/Users/me/.claude-work" };
    yield* prepareRuntimeSession(
      prepareInput(
        yield* sessions,
        calls,
        false,
        undefined,
        { ...target, instanceHome },
        "claudeAgent",
      ),
    );
    assert.deepEqual(extraPaths, [[instanceHome]]);
    assert.deepEqual(defaultHomes, [undefined]);
  }),
);

const recordingNotice = Effect.gen(function* () {
  const written: Array<ReadonlyArray<OrchestrationV2DomainEvent>> = [];
  const notice = {
    eventSink: {
      writeIfRunCurrent: (write: { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> }) =>
        Effect.sync(() => void written.push(write.events)),
    },
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    run: { id: "run-1", threadId: "thread-1", providerInstanceId: claudeInstance },
    attempt: { id: "attempt-1" },
    rootNode: { id: "node-1" },
    providerThreadId: "provider-thread-1",
  } as unknown as RuntimeStartNotice;
  return { written, notice };
});

it.effect("warns, and still starts, when the runtime cannot see the default Codex home", () =>
  Effect.gen(function* () {
    const { written, notice } = yield* recordingNotice;
    const { calls, defaultHomes, sessions } = readyCalls({
      ready: {
        runtimeId,
        runtime,
        source: "chosen",
        projectRoot,
        runtimeProjectRoot: projectRoot,
        pathCheck: {
          problems: [],
          checkedCount: 3,
          unsharedHomes: [
            {
              label: "codexHome",
              hostPath: "/Users/me/.codex",
              runtimePath: "~/.codex",
              problem: "missing",
            },
          ],
        },
      },
    });
    yield* prepareRuntimeSession(
      prepareInput(yield* sessions, calls, false, notice, target, "codex"),
    );
    assert.deepEqual(defaultHomes, ["codexHome"]);
    const payloads = written.flat().map((event) => (event as { payload: object }).payload);
    assert.equal(payloads.length, 2);
    assert.deepInclude(payloads[1]!, {
      type: "system_notice",
      message: `~/.codex isn't shared with ${runtime.displayName}, so Codex there can't resume earlier conversations or show their history.`,
      level: "warning",
    });
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it.effect("asks for the default Claude home and writes no warning when it is shared", () =>
  Effect.gen(function* () {
    const { written, notice } = yield* recordingNotice;
    const { calls, defaultHomes, sessions } = readyCalls();
    yield* prepareRuntimeSession(
      prepareInput(yield* sessions, calls, false, notice, target, "claudeAgent"),
    );
    assert.deepEqual(defaultHomes, ["claudeHome"]);
    assert.isFalse(
      written
        .flat()
        .some((event) => (event as { payload: { level?: string } }).payload.level === "warning"),
    );
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it.effect("writes one starting notice through writeIfRunCurrent", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const { written, notice } = yield* recordingNotice;

    yield* prepareRuntimeSession(prepareInput(yield* sessions, calls, false, notice));

    assert.equal(written.length, 1);
    const [event] = written[0]!;
    assert.deepInclude((event as { payload: object }).payload, {
      type: "system_notice",
      title: "Starting runtime",
      message: `Starting ${runtime.displayName}…`,
      level: "info",
      status: "completed",
    });
  }).pipe(Effect.provide(IdAllocator.layer)),
);

it.effect("skips the runtime check for a live session recorded under the same key", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const ready = yield* sessions;
    yield* prepareRuntimeSession(prepareInput(ready, calls, false));
    calls.length = 0;
    yield* prepareRuntimeSession(prepareInput(ready, calls, true));
    assert.deepEqual(calls, []);
  }),
);

it.effect("releases a live session recorded under another key before checking", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls();
    const ready = yield* sessions;
    ready.recordSessionKey(providerSessionId, "host");
    yield* prepareRuntimeSession(prepareInput(ready, calls, true));
    assert.deepEqual(calls, ["release", "ensureReady"]);
  }),
);

it.effect("passes a runtime failure through with its code", () =>
  Effect.gen(function* () {
    const { calls, sessions } = readyCalls({ fail: true });
    const error = yield* prepareRuntimeSession(prepareInput(yield* sessions, calls, false)).pipe(
      Effect.flip,
    );
    assert.equal((error as { code?: string }).code, "t3_runtime_exec_failed");
  }),
);

it("titles each runtime failure code", () => {
  assert.equal(runtimeFailureTitle("t3_runtime_start_failed"), "Runtime didn't start");
  assert.equal(runtimeFailureTitle("t3_runtime_other"), "Runtime problem");
});

const hostShared = IdAllocator.derive.providerSession({
  providerInstanceId: ProviderInstanceId.make("codex"),
});
const runtimeShared = IdAllocator.derive.providerSession({
  providerInstanceId: ProviderInstanceId.make("codex"),
  runtime: { runtimeId, projectRoot },
});

it.effect("moves a thread to the session of its current Run in, in either direction", () =>
  Effect.gen(function* () {
    const codex = ProviderInstanceId.make("codex");
    assert.equal(
      yield* keepProviderSessionId(hostShared, Effect.succeed(runtimeShared), codex),
      runtimeShared,
    );
    assert.equal(
      yield* keepProviderSessionId(runtimeShared, Effect.succeed(hostShared), codex),
      hostShared,
    );
  }),
);

it.effect("keeps a per-thread id without computing a fresh one, and fills a missing one", () =>
  Effect.gen(function* () {
    const codex = ProviderInstanceId.make("codex");
    const perThread = ProviderSessionId.make("session-per-thread");
    assert.equal(
      yield* keepProviderSessionId(perThread, Effect.die("must not compute a fresh id"), codex),
      perThread,
    );
    assert.equal(
      yield* keepProviderSessionId(null, Effect.succeed(runtimeShared), codex),
      runtimeShared,
    );
  }),
);

it("points the MCP endpoint at the runtime's host address", () => {
  const session = {
    endpoint: "http://127.0.0.1:3773/mcp",
    authorizationHeader: "Bearer token",
  } as McpProviderSessionConfig;
  const viaDocker = withRuntimeMcpEndpoint(session, {
    runtime: { ...target, runtime: { ...runtime, hostAddress: "host.docker.internal" } },
  });
  assert.equal(viaDocker?.endpoint, "http://host.docker.internal:3773/mcp");
  assert.equal(viaDocker?.authorizationHeader, "Bearer token");
  assert.strictEqual(withRuntimeMcpEndpoint(session, {}), session);
});
