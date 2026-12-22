import { describe, expect, it } from "@effect/vitest";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import { vi } from "vite-plus/test";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  EnvironmentId,
  type FilesystemBrowseEntry,
  type IssueListInput,
  type IssueListResult,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ArchivedShellSnapshot,
  ThreadId,
  ProjectId,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type PreviewEvent,
  type ServerConfig,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalMetadataStreamEvent,
  type TerminalSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createOrchestrationEnvironmentAtoms } from "./orchestration.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";
import { createPreviewEnvironmentAtoms } from "./preview.ts";
import { createFilesystemEnvironmentAtoms } from "./filesystem.ts";
import { createIssueEnvironmentAtoms, createMergedIssueListAtoms } from "./issues.ts";
import type { QueryPersistence } from "./queryPersistence.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { v2Now, v2Project, v2ThreadId, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { createTerminalEnvironmentAtoms } from "./terminal.ts";
import {
  atomCommandFailureMessage,
  createAtomCommandScheduler,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  selectEnvironmentQueryData,
  createEnvironmentSubscriptionAtomFamily,
  createRuntimeCommand,
  environmentSessionGenerationAtom,
  executeAtomQuery,
  squashAtomCommandFailure,
  type QueryAnswerHandler,
} from "./runtime.ts";

const QUERY_ENVIRONMENT = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("query-environment"),
  label: "Query environment",
  httpBaseUrl: "https://query.example.test",
  wsBaseUrl: "wss://query.example.test",
});

const decodeNumber = Schema.decodeUnknownEffect(Schema.Number);

const QUERY_RPC_SESSION = {} as RpcSession.RpcSession;

class TestQueryError extends Schema.TaggedError<TestQueryError>()("TestQueryError", {
  message: Schema.String,
}) {}

const OFFLINE_QUERY_FAILURE = new ConnectionTransientError({
  reason: "transport",
  detail: "Relay is unavailable.",
});

const BLOCKED_QUERY_FAILURE = new ConnectionBlockedError({
  reason: "permission",
  detail: "Access denied.",
});

function queryConnectionState(
  overrides: Partial<SupervisorConnectionState> = {},
): SupervisorConnectionState {
  return {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
    ...overrides,
  };
}

const CONFIG_WITHOUT_CAPABILITIES = {
  environment: { capabilities: {} },
} as unknown as ServerConfig;

const makeEnvironmentQueryHarness = Effect.fn("TestEnvironmentQuery.makeHarness")(function* <A, E>(
  execute: Effect.Effect<A, E>,
  {
    refreshTrigger,
    refreshIntervalMs,
    idleTtlMs,
    persistence,
    initialState,
    rpcSession,
    isFinal,
    onAnswer,
  }: {
    readonly refreshTrigger?: Atom.Atom<unknown>;
    readonly refreshIntervalMs?: number;
    readonly onAnswer?: QueryAnswerHandler<undefined, A>;
    readonly isFinal?: (value: A) => boolean;
    readonly idleTtlMs?: number;
    readonly persistence?: QueryPersistence<A>;
    readonly initialState?: SupervisorConnectionState;
    readonly rpcSession?: RpcSession.RpcSession;
  } = {},
) {
  const supervisorState = yield* SubscriptionRef.make(initialState ?? queryConnectionState());
  const supervisorSession = yield* SubscriptionRef.make(
    // A test session names no capability unless it brings its own config, as an older server does.
    Option.some(
      rpcSession
        ? {
            ...rpcSession,
            initialConfig: rpcSession.initialConfig ?? Effect.succeed(CONFIG_WITHOUT_CAPABILITIES),
          }
        : QUERY_RPC_SESSION,
    ),
  );
  const streamGeneration = yield* SubscriptionRef.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: QUERY_ENVIRONMENT,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) =>
    SubscriptionRef.changes(streamGeneration).pipe(
      Stream.switchMap(() =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      ),
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
  );
  const family = createEnvironmentQueryAtomFamily(runtime, {
    label: "test.environment-query",
    staleTimeMs: 60_000,
    ...(persistence === undefined ? {} : { persistence }),
    execute: () => execute,
    ...(refreshTrigger === undefined ? {} : { refreshTrigger: () => refreshTrigger }),
    ...(refreshIntervalMs === undefined ? {} : { refreshIntervalMs }),
    ...(idleTtlMs === undefined ? {} : { idleTtlMs }),
    ...(isFinal === undefined ? {} : { isFinal }),
    ...(onAnswer === undefined ? {} : { onAnswer }),
  });

  return {
    runtime,
    family,
    atom: family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined }),
    supervisorSession,
    supervisorState,
    streamGeneration,
  };
});

/**
 * `getResult` resumes from inside the query's listener, so it only unsubscribes
 * once the reader yields.
 */
const readEnvironmentQuery = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

const mountEnvironmentQuery = Effect.fn("TestEnvironmentQuery.mount")(function* <A>(
  atom: Atom.Atom<A>,
) {
  const registry = AtomRegistry.make();
  const unmount = registry.mount(atom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      registry.dispose();
    }),
  );
  return registry;
});

it.effect("keeps complete review metadata visible while a refresh is held", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let fullReads = 0;
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.gen(function* () {
            if (!input.trackedOnly && ++fullReads > 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(0),
              ...(input.trackedOnly ? { incomplete: true } : {}),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree" as const,
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: "",
                  diffHash: String(fullReads),
                  truncated: false,
                  patchesDeferred: true,
                  files: (input.trackedOnly ? ["tracked"] : ["tracked", "untracked"]).map(
                    (path) => ({ path, previousPath: null, additions: 1, deletions: 0 }),
                  ),
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const atom = createReviewEnvironmentAtoms(harness.runtime).diffPreview({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: { cwd: "/project", sourceKind: "working-tree", metadataOnly: true },
    });
    const registry = yield* mountEnvironmentQuery(atom);
    expect((yield* readEnvironmentQuery(registry, atom)).sources[0]!.files).toHaveLength(2);
    registry.refresh(atom);
    yield* Deferred.await(started);
    yield* Effect.sync(() => {
      const value = AsyncResult.getOrElse(registry.get(atom), () => null);
      expect(value?.incomplete).not.toBe(true);
      expect(value?.sources[0]!.files).toHaveLength(2);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    expect((yield* readEnvironmentQuery(registry, atom)).sources[0]!.diffHash).toBe("2");
  }),
);

it.effect("re-reads a file patch read while its preview revalidated to a new fingerprint", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const previewStarted = yield* Deferred.make<void>();
    const releasePreview = yield* Deferred.make<void>();
    let previewReads = 0;
    let patchReads = 0;
    let fileVersion = "v1";
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.gen(function* () {
            if (input.file) patchReads += 1;
            else if (++previewReads === 2) {
              yield* Deferred.succeed(previewStarted, undefined);
              yield* Deferred.await(releasePreview);
            }
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(previewReads),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree" as const,
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: input.file ? `diff-${fileVersion}` : "",
                  diffHash: fileVersion,
                  truncated: false,
                  patchesDeferred: true,
                  files: [
                    {
                      path: "a.ts",
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fileVersion,
                    },
                  ],
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const review = createReviewEnvironmentAtoms(harness.runtime);
    const previewInput = {
      cwd: "/project",
      sourceKind: "working-tree",
      metadataOnly: true,
    } as const;
    const preview = review.diffPreview({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: previewInput,
    });
    const registry = yield* mountEnvironmentQuery(preview);
    yield* readEnvironmentQuery(registry, preview);

    // Opening the Diff panel revalidates the preview and reads the visible patches at once.
    registry.refresh(preview);
    yield* Deferred.await(previewStarted);
    const patch = review.diffFilePatch({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: {
        request: {
          cwd: "/project",
          sourceKind: "working-tree",
          file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
        },
        cacheKey: "a.ts",
        preview: previewInput,
      },
    });
    registry.mount(patch);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-v1");
    expect(patchReads).toBe(1);

    // The file is edited after the patch read but before the preview's read sees it.
    fileVersion = "v2";
    yield* Deferred.succeed(releasePreview, undefined);
    yield* readEnvironmentQuery(registry, preview);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-v2");
    expect(patchReads).toBe(2);

    // An unchanged revalidation with a newer generatedAt keeps the cached patch.
    now = 1;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(2);

    // A revalidation whose file fingerprint changed after the patch was read still refreshes it.
    now = 2;
    fileVersion = "v3";
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(3);
  }),
);

it.effect("keeps manual Issues refresh intent through an overlapping write", () =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<IssueListInput>();
    const release = yield* Deferred.make<void>();
    const answer: IssueListResult = {
      viewers: {},
      trackers: [],
      entries: [],
      errors: [],
      nextCursors: {},
    };
    const rpcSession = {
      client: {
        [WS_METHODS.issuesList]: (input: IssueListInput) =>
          Queue.offer(requests, input).pipe(
            Effect.andThen(input.refresh ? Deferred.await(release) : Effect.void),
            Effect.as(answer),
          ),
      },
    } as unknown as RpcSession.RpcSession;
    const { runtime } = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const issues = createIssueEnvironmentAtoms(runtime);
    const listings = createMergedIssueListAtoms(issues, String);
    const target = {
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: { state: "all" },
    } as const;
    const registry = yield* mountEnvironmentQuery(listings.atom([target]));
    expect(yield* Queue.take(requests)).toEqual({ state: "all" });
    yield* readEnvironmentQuery(registry, issues.list(target));

    listings.refresh(registry, [target], "manual");
    expect(yield* Queue.take(requests)).toEqual({ state: "all", refresh: true });

    listings.refreshEnvironment(registry, target.environmentId);
    expect(yield* Queue.take(requests)).toEqual({ state: "all", refresh: true });

    yield* Deferred.succeed(release, undefined);
    yield* readEnvironmentQuery(registry, issues.list(target));
    listings.refreshEnvironment(registry, target.environmentId);
    expect(yield* Queue.take(requests)).toEqual({ state: "all" });
  }),
);

it.effect(
  "refreshes a waiting file patch when an overlapping preview sees a changed fingerprint",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const patch1Started = yield* Deferred.make<void>();
      const releasePatch1 = yield* Deferred.make<void>();
      let previewReads = 0;
      let patchReads = 0;
      let fileVersion = "v1";
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const attempt = ++patchReads;
                const readVersion = fileVersion;
                if (attempt === 1) {
                  yield* Deferred.succeed(patch1Started, undefined);
                  yield* Deferred.await(releasePatch1);
                }
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${readVersion}`,
                      diffHash: readVersion,
                      truncated: false,
                      files: [
                        {
                          path: "a.ts",
                          previousPath: null,
                          additions: 1,
                          deletions: 0,
                          fingerprint: readVersion,
                        },
                      ],
                    },
                  ],
                };
              }
              previewReads += 1;
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(previewReads),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: fileVersion,
                    truncated: false,
                    patchesDeferred: true,
                    files: [
                      {
                        path: "a.ts",
                        previousPath: null,
                        additions: 1,
                        deletions: 0,
                        fingerprint: fileVersion,
                      },
                    ],
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const registry = yield* mountEnvironmentQuery(preview);
      yield* readEnvironmentQuery(registry, preview);

      // Start patch read #1 before the edit so it captures pre-edit content ("v1") while still in-flight.
      const patch = review.diffFilePatch({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: {
          request: {
            cwd: "/project",
            sourceKind: "working-tree",
            file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
          },
          cacheKey: "a.ts",
          preview: previewInput,
        },
      });
      registry.mount(patch);
      yield* Deferred.await(patch1Started);

      // File edits to "v2" and preview #2 finishes while patch read #1 is still waiting.
      now = 1;
      fileVersion = "v2";
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);

      // Even if patch read #1 completes afterward, diffFilePatch must settle on the fresh "v2" patch.
      yield* Deferred.succeed(releasePatch1, undefined);
      const settled = yield* readEnvironmentQuery(registry, patch);
      expect(settled.diff).toBe("diff-v2");
      expect(patchReads).toBe(2);

      // A later unchanged preview with "v2" must keep the refreshed patch cached.
      now = 2;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* readEnvironmentQuery(registry, patch);
      expect(patchReads).toBe(2);
    }),
);

it.effect(
  "refreshes a file patch started before a preview refresh even if it completes after the refresh starts",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const patch1Started = yield* Deferred.make<void>();
      const releasePatch1 = yield* Deferred.make<void>();
      const preview2Started = yield* Deferred.make<void>();
      const releasePreview2 = yield* Deferred.make<void>();
      let previewReads = 0;
      let patchReads = 0;
      let fileVersion = "v1";
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const attempt = ++patchReads;
                const readVersion = fileVersion;
                if (attempt === 1) {
                  yield* Deferred.succeed(patch1Started, undefined);
                  yield* Deferred.await(releasePatch1);
                }
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${readVersion}`,
                      diffHash: readVersion,
                      truncated: false,
                      files: [
                        {
                          path: "a.ts",
                          previousPath: null,
                          additions: 1,
                          deletions: 0,
                          fingerprint: readVersion,
                        },
                      ],
                    },
                  ],
                };
              }
              const attempt = ++previewReads;
              if (attempt === 2) {
                yield* Deferred.succeed(preview2Started, undefined);
                yield* Deferred.await(releasePreview2);
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(attempt),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: fileVersion,
                    truncated: false,
                    patchesDeferred: true,
                    files: [
                      {
                        path: "a.ts",
                        previousPath: null,
                        additions: 1,
                        deletions: 0,
                        fingerprint: fileVersion,
                      },
                    ],
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const registry = yield* mountEnvironmentQuery(preview);
      yield* readEnvironmentQuery(registry, preview);

      // Patch #1 starts at now = 1 capturing "v1".
      now = 1;
      const patch = review.diffFilePatch({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: {
          request: {
            cwd: "/project",
            sourceKind: "working-tree",
            file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
          },
          cacheKey: "a.ts",
          preview: previewInput,
        },
      });
      registry.mount(patch);
      yield* Deferred.await(patch1Started);

      // File edits to "v2" and preview refresh starts at now = 2 (since = 2).
      fileVersion = "v2";
      now = 2;
      registry.refresh(preview);
      yield* Deferred.await(preview2Started);

      // Patch #1 finishes at now = 3 (completion timestamp 3 >= 2, but startedAt 1 < 2).
      now = 3;
      yield* Deferred.succeed(releasePatch1, undefined);
      const stale = yield* readEnvironmentQuery(registry, patch);
      expect(stale.diff).toBe("diff-v1");
      expect(patchReads).toBe(1);

      // Preview #2 finishes at now = 4 with "v2"; patch must refresh to "v2" instead of staying stale.
      now = 4;
      yield* Deferred.succeed(releasePreview2, undefined);
      yield* readEnvironmentQuery(registry, preview);
      const settled = yield* readEnvironmentQuery(registry, patch);
      expect(settled.diff).toBe("diff-v2");
      expect(patchReads).toBe(2);

      // A later unchanged preview keeps "v2" cached.
      now = 5;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* readEnvironmentQuery(registry, patch);
      expect(patchReads).toBe(2);
    }),
);

it.effect(
  "reads files asked for together in one request, except long ones, renames and those it leaves out",
  () =>
    Effect.gen(function* () {
      const PATHS = ["a.ts", "huge.ts", "long.ts", "moved.ts", "y.ts", "z.ts"];
      const previousPath = (path: string) => (path === "moved.ts" ? "old.ts" : null);
      const reads: Array<string | ReadonlyArray<string>> = [];
      const rpcSession = {
        initialConfig: Effect.succeed({
          environment: { capabilities: { reviewFileGroups: true } },
        } as unknown as ServerConfig),
        client: {
          [WS_METHODS.reviewGetDiffPreview]: ({ cwd, file, files }: ReviewDiffPreviewInput) =>
            Effect.sync(() => {
              const source = (paths: ReadonlyArray<string>) => ({
                id: "working-tree",
                kind: "working-tree" as const,
                title: "Uncommitted",
                baseRef: "HEAD",
                headRef: null,
                diff: `diff-${paths[0]}`,
                diffHash: paths.join(),
                truncated: false,
                files: paths.map((path) => ({
                  path,
                  previousPath: previousPath(path),
                  additions: path === "long.ts" ? 9_000 : 1,
                  deletions: 0,
                })),
              });
              if (file) reads.push(file.path);
              if (files) reads.push(files.map(({ path }) => path));
              return {
                cwd,
                generatedAt: DateTime.makeUnsafe(0),
                sources: file
                  ? [source([file.path])]
                  : files
                    ? // The server leaves out a file that passes the group's output limit.
                      files.flatMap(({ path }) => (path === "huge.ts" ? [] : [source([path])]))
                    : [source(PATHS)],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const preview = { cwd: "/project", metadataOnly: true };
      const { environmentId } = QUERY_ENVIRONMENT;
      const listed = yield* mountEnvironmentQuery(
        review.diffPreview({ environmentId, input: preview }),
      );
      yield* readEnvironmentQuery(listed, review.diffPreview({ environmentId, input: preview }));
      const patches = PATHS.map((path) =>
        review.diffFilePatch({
          environmentId,
          input: {
            request: {
              cwd: "/project",
              file: { sourceKind: "working-tree", path, previousPath: previousPath(path) },
            },
            cacheKey: "scope",
            preview,
          },
        }),
      );
      for (const patch of patches) listed.mount(patch);
      const settled = yield* Effect.forEach(patches, (patch) =>
        readEnvironmentQuery(listed, patch),
      );
      expect(settled.map(({ diff }) => diff)).toEqual(PATHS.map((path) => `diff-${path}`));
      expect(reads.map(String).toSorted()).toEqual([
        "a.ts,huge.ts",
        "huge.ts",
        "long.ts",
        "moved.ts",
        "y.ts,z.ts",
      ]);
    }),
);

it.effect(
  "does not double-read file patches mounted simultaneously with an initial diff preview",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const paths = ["file-1.ts", "file-2.ts", "file-3.ts", "file-4.ts", "file-5.ts"] as const;
      const fingerprints = new Map<string, string>(
        paths.map((path, index) => [path, `fp-${index + 1}-v1`]),
      );
      const previewStarted = yield* Deferred.make<void>();
      const releasePreview = yield* Deferred.make<void>();
      const releasePatches = yield* Deferred.make<void>();
      const initialPatchesActive = yield* Deferred.make<void>();
      let previewReads = 0;
      let patchReads = 0;
      let activePatchReads = 0;
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const path = input.file.path;
                const attempt = ++patchReads;
                if (attempt <= paths.length) {
                  activePatchReads += 1;
                  // `diffFilePatch` permits 4 concurrent reads; waiting for 4 proves all 5 are still in flight.
                  if (activePatchReads === 4) {
                    yield* Deferred.succeed(initialPatchesActive, undefined);
                  }
                  yield* Deferred.await(releasePatches);
                }
                const fingerprint = fingerprints.get(path)!;
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${path}-${fingerprint}`,
                      diffHash: fingerprint,
                      truncated: false,
                      files: [
                        {
                          path,
                          previousPath: null,
                          additions: 1,
                          deletions: 0,
                          fingerprint,
                        },
                      ],
                    },
                  ],
                };
              }
              const readNumber = ++previewReads;
              if (readNumber === 1) {
                yield* Deferred.succeed(previewStarted, undefined);
                yield* Deferred.await(releasePreview);
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(readNumber),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: `preview-${readNumber}`,
                    truncated: false,
                    patchesDeferred: true,
                    files: paths.map((path) => ({
                      path,
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fingerprints.get(path)!,
                    })),
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const patchAtoms = paths.map((path) =>
        review.diffFilePatch({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: {
            request: {
              cwd: "/project",
              sourceKind: "working-tree",
              file: { sourceKind: "working-tree", path, previousPath: null },
            },
            cacheKey: path,
            preview: previewInput,
          },
        }),
      );
      const registry = AtomRegistry.make();
      const unmounts = [registry.mount(preview), ...patchAtoms.map((atom) => registry.mount(atom))];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const unmount of unmounts) unmount();
          registry.dispose();
        }),
      );

      // Resolve the initial preview while all 5 patch queries are still waiting on their initial read.
      yield* Deferred.await(previewStarted);
      yield* Deferred.await(initialPatchesActive);
      // Let Atom's synchronous build flush finish before resolving preview so get.once(patch) does not re-enter mid-build.
      yield* Effect.promise(() => Promise.resolve());
      yield* Deferred.succeed(releasePreview, undefined);
      yield* readEnvironmentQuery(registry, preview);

      yield* Deferred.succeed(releasePatches, undefined);
      const settled = yield* Effect.forEach(patchAtoms, (atom) =>
        readEnvironmentQuery(registry, atom),
      );
      expect(settled.map((source) => source.diff)).toEqual(
        paths.map((path) => `diff-${path}-${fingerprints.get(path)!}`),
      );
      expect(patchReads).toBe(5);

      // An unchanged refresh with a newer generatedAt must perform zero refetches.
      now = 1;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* Effect.forEach(patchAtoms, (atom) => readEnvironmentQuery(registry, atom));
      expect(patchReads).toBe(5);

      // Changing one file's fingerprint later must still refresh only that file.
      now = 2;
      fingerprints.set("file-3.ts", "fp-3-v2");
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      const afterEdit = yield* Effect.forEach(patchAtoms, (atom) =>
        readEnvironmentQuery(registry, atom),
      );
      expect(afterEdit[2]!.diff).toBe("diff-file-3.ts-fp-3-v2");
      expect(patchReads).toBe(6);
    }),
);

it.effect(
  "refreshes waiting and older settled patches when an initially failed diff preview succeeds on retry",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const waitingPatchStarted = yield* Deferred.make<void>();
      const releaseWaitingPatch = yield* Deferred.make<void>();
      const previewFailed = yield* Deferred.make<void>();
      let previewReads = 0;
      const patchReads = new Map<string, number>();
      let fileVersion = "v1";
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const path = input.file.path;
                const attempt = (patchReads.get(path) ?? 0) + 1;
                patchReads.set(path, attempt);
                const readVersion = fileVersion;
                if (path === "a.ts" && attempt === 1) {
                  yield* Deferred.succeed(waitingPatchStarted, undefined);
                  yield* Deferred.await(releaseWaitingPatch);
                }
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${path}-${readVersion}`,
                      diffHash: readVersion,
                      truncated: false,
                      files: [
                        {
                          path,
                          previousPath: null,
                          additions: 1,
                          deletions: 0,
                          fingerprint: readVersion,
                        },
                      ],
                    },
                  ],
                };
              }
              const attempt = ++previewReads;
              if (attempt === 1) {
                return yield* new TestQueryError({ message: "preview unavailable" });
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(attempt),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: fileVersion,
                    truncated: false,
                    patchesDeferred: true,
                    files: ["a.ts", "b.ts"].map((path) => ({
                      path,
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fileVersion,
                    })),
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const makePatch = (path: string) =>
        review.diffFilePatch({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: {
            request: {
              cwd: "/project",
              sourceKind: "working-tree",
              file: { sourceKind: "working-tree", path, previousPath: null },
            },
            cacheKey: path,
            preview: previewInput,
          },
        });
      const waitingPatch = makePatch("a.ts");
      const settledPatch = makePatch("b.ts");
      const registry = AtomRegistry.make();
      const unsubscribePreview = registry.subscribe(
        preview,
        (result) => {
          if (!result.waiting && AsyncResult.isFailure(result)) {
            Deferred.doneUnsafe(previewFailed, Exit.void);
          }
        },
        { immediate: true },
      );
      const unmountWaiting = registry.mount(waitingPatch);
      const unmountSettled = registry.mount(settledPatch);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubscribePreview();
          unmountWaiting();
          unmountSettled();
          registry.dispose();
        }),
      );

      yield* Deferred.await(waitingPatchStarted);
      expect((yield* readEnvironmentQuery(registry, settledPatch)).diff).toBe("diff-b.ts-v1");
      yield* Deferred.await(previewFailed);

      // Edit files and retry preview while a.ts is still in-flight and b.ts settled before the retry.
      now = 1;
      fileVersion = "v2";
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);

      yield* Deferred.succeed(releaseWaitingPatch, undefined);
      expect((yield* readEnvironmentQuery(registry, waitingPatch)).diff).toBe("diff-a.ts-v2");
      expect((yield* readEnvironmentQuery(registry, settledPatch)).diff).toBe("diff-b.ts-v2");
      expect(patchReads.get("a.ts")).toBe(2);
      expect(patchReads.get("b.ts")).toBe(2);

      // A later unchanged preview keeps both refreshed patches cached.
      now = 2;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* readEnvironmentQuery(registry, waitingPatch);
      yield* readEnvironmentQuery(registry, settledPatch);
      expect(patchReads.get("a.ts")).toBe(2);
      expect(patchReads.get("b.ts")).toBe(2);
    }),
);

it.effect(
  "does not double-read tracked or untracked file patches across trackedOnly and completionDelta cold load",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const trackedPatchStarted = yield* Deferred.make<void>();
      const untrackedPatchStarted = yield* Deferred.make<void>();
      const releasePatches = yield* Deferred.make<void>();
      const releaseTrackedPreview = yield* Deferred.make<void>();
      const sawTrackedPreview = yield* Deferred.make<void>();
      const releaseCompletionPreview = yield* Deferred.make<void>();
      const patchReads = new Map<string, number>();
      const trackedFile = {
        path: "m-tracked.ts",
        previousPath: null,
        additions: 2,
        deletions: 1,
        fingerprint: "fp-m",
      };
      const untrackedFile = {
        path: "a-untracked.ts",
        previousPath: null,
        additions: 3,
        deletions: 0,
        fingerprint: "fp-a",
      };
      let previewReads = 0;
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const path = input.file.path;
                const attempt = (patchReads.get(path) ?? 0) + 1;
                patchReads.set(path, attempt);
                if (attempt === 1) {
                  yield* Deferred.succeed(
                    path === trackedFile.path ? trackedPatchStarted : untrackedPatchStarted,
                    undefined,
                  );
                  yield* Deferred.await(releasePatches);
                }
                const stat = path === trackedFile.path ? trackedFile : untrackedFile;
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${path}`,
                      diffHash: stat.fingerprint,
                      truncated: false,
                      files: [stat],
                    },
                  ],
                };
              }
              const readNumber = ++previewReads;
              if (input.trackedOnly) {
                yield* Deferred.await(releaseTrackedPreview);
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(readNumber),
                  incomplete: true,
                  completionToken: "tok-1",
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: "",
                      diffHash: "tracked-hash",
                      truncated: false,
                      patchesDeferred: true,
                      files: [trackedFile],
                    },
                  ],
                };
              }
              if (input.completionDelta) {
                yield* Deferred.await(releaseCompletionPreview);
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(readNumber),
                  completionMode: "append-files" as const,
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: "",
                      diffHash: "merged-hash",
                      truncated: false,
                      patchesDeferred: true,
                      files: [untrackedFile],
                    },
                  ],
                };
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(readNumber),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: "merged-hash",
                    truncated: false,
                    patchesDeferred: true,
                    files: [untrackedFile, trackedFile],
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const makePatch = (path: string) =>
        review.diffFilePatch({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: {
            request: {
              cwd: "/project",
              sourceKind: "working-tree",
              file: { sourceKind: "working-tree", path, previousPath: null },
            },
            cacheKey: path,
            preview: previewInput,
          },
        });
      const trackedPatch = makePatch(trackedFile.path);
      const untrackedPatch = makePatch(untrackedFile.path);
      const registry = AtomRegistry.make();
      const unmounts = [
        registry.subscribe(
          preview,
          (result) => {
            if (AsyncResult.isSuccess(result) && result.value.incomplete === true) {
              Deferred.doneUnsafe(sawTrackedPreview, Exit.void);
            }
          },
          { immediate: true },
        ),
        registry.mount(trackedPatch),
        registry.mount(untrackedPatch),
      ];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const unmount of unmounts) unmount();
          registry.dispose();
        }),
      );

      yield* Deferred.await(trackedPatchStarted);
      yield* Deferred.await(untrackedPatchStarted);
      yield* Deferred.succeed(releaseTrackedPreview, undefined);
      yield* Deferred.await(sawTrackedPreview);
      yield* Deferred.succeed(releaseCompletionPreview, undefined);
      yield* readEnvironmentQuery(registry, preview);

      yield* Deferred.succeed(releasePatches, undefined);
      expect((yield* readEnvironmentQuery(registry, trackedPatch)).diff).toBe("diff-m-tracked.ts");
      expect((yield* readEnvironmentQuery(registry, untrackedPatch)).diff).toBe(
        "diff-a-untracked.ts",
      );
      expect(patchReads.get(trackedFile.path)).toBe(1);
      expect(patchReads.get(untrackedFile.path)).toBe(1);

      now = 1;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* readEnvironmentQuery(registry, trackedPatch);
      yield* readEnvironmentQuery(registry, untrackedPatch);
      expect(patchReads.get(trackedFile.path)).toBe(1);
      expect(patchReads.get(untrackedFile.path)).toBe(1);
    }),
);

it.effect("refreshes only files whose fingerprint changed across diff preview refreshes", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    let previewReads = 0;
    const patchReads = new Map<string, number>();
    let aFingerprint: string | undefined = "fp-a1";
    let bFingerprint: string | undefined = "fp-b1";
    let diffHash = "hash-1";
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.sync((): ReviewDiffPreviewResult => {
            if (input.file) {
              patchReads.set(input.file.path, (patchReads.get(input.file.path) ?? 0) + 1);
            } else {
              previewReads += 1;
            }
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(previewReads),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree",
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: "",
                  diffHash,
                  truncated: false,
                  patchesDeferred: true,
                  files: [
                    {
                      path: "a.ts",
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      ...(aFingerprint === undefined ? {} : { fingerprint: aFingerprint }),
                    },
                    {
                      path: "b.ts",
                      previousPath: null,
                      additions: 2,
                      deletions: 1,
                      ...(bFingerprint === undefined ? {} : { fingerprint: bFingerprint }),
                    },
                  ],
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const review = createReviewEnvironmentAtoms(harness.runtime);
    const previewInput = {
      cwd: "/project",
      sourceKind: "working-tree",
      metadataOnly: true,
    } as const;
    const preview = review.diffPreview({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: previewInput,
    });
    const makePatch = (path: string) =>
      review.diffFilePatch({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: {
          request: {
            cwd: "/project",
            sourceKind: "working-tree",
            file: { sourceKind: "working-tree", path, previousPath: null },
          },
          cacheKey: path,
          preview: previewInput,
        },
      });
    const patchA = makePatch("a.ts");
    const patchB = makePatch("b.ts");
    const registry = yield* mountEnvironmentQuery(preview);
    yield* readEnvironmentQuery(registry, preview);
    registry.mount(patchA);
    registry.mount(patchB);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(1);
    expect(patchReads.get("b.ts")).toBe(1);

    // Unchanged refresh with a new generatedAt keeps both patches cached.
    now = 1;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(1);
    expect(patchReads.get("b.ts")).toBe(1);

    // Changing only b.ts refreshes b.ts without busting a.ts.
    now = 2;
    bFingerprint = "fp-b2";
    diffHash = "hash-2";
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(1);
    expect(patchReads.get("b.ts")).toBe(2);

    // Without a per-file fingerprint, as from older servers or submodules, every refresh re-reads.
    now = 3;
    aFingerprint = undefined;
    bFingerprint = undefined;
    diffHash = "legacy-deferred-hash";
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(2);
    expect(patchReads.get("b.ts")).toBe(3);

    now = 4;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(3);
    expect(patchReads.get("b.ts")).toBe(4);
  }),
);

it.effect("re-reads a patch read at B once its preview returns to A, and on Refresh", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    let fileVersion = "A";
    let patchReads = 0;
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.sync((): ReviewDiffPreviewResult => {
            if (input.file) patchReads += 1;
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(now),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree",
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: input.file ? `diff-${fileVersion}` : "",
                  diffHash: fileVersion,
                  truncated: false,
                  patchesDeferred: input.file === undefined,
                  files: [
                    {
                      path: "a.ts",
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fileVersion,
                    },
                  ],
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const review = createReviewEnvironmentAtoms(harness.runtime);
    const previewTarget = {
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: { cwd: "/project", sourceKind: "working-tree", metadataOnly: true },
    } as const;
    const preview = review.diffPreview(previewTarget);
    const patch = review.diffFilePatch({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: {
        request: {
          cwd: "/project",
          sourceKind: "working-tree",
          file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
        },
        cacheKey: "a.ts",
        preview: previewTarget.input,
      },
    });
    const registry = yield* mountEnvironmentQuery(preview);
    yield* readEnvironmentQuery(registry, preview);

    // The patch is first read at B, after the preview saw A; the file then returns to A.
    now = 1;
    fileVersion = "B";
    registry.mount(patch);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-B");
    fileVersion = "A";

    // The preview's key is unchanged (A → A), but the patch's fingerprint is B.
    now = 2;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-A");
    expect(patchReads).toBe(2);

    // An unchanged refresh keeps the matching patch cached.
    now = 3;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(2);

    // A user Refresh re-reads the patch even when nothing changed.
    now = 4;
    review.markDiffPreviewUserRefresh(registry, previewTarget);
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(3);

    // A user Refresh that also changes the file reads the patch once, not twice.
    now = 5;
    fileVersion = "C";
    review.markDiffPreviewUserRefresh(registry, previewTarget);
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-C");
    expect(patchReads).toBe(4);
  }),
);

it.effect("re-reads a patch read during a pending preview once the user Refreshes", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const previewStarted = yield* Deferred.make<void>();
    const releasePreview = yield* Deferred.make<void>();
    let fileVersion = "A";
    let previewReads = 0;
    let patchReads = 0;
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.gen(function* () {
            if (input.file) patchReads += 1;
            else if (++previewReads >= 2) {
              yield* Deferred.succeed(previewStarted, undefined);
              yield* Deferred.await(releasePreview);
            }
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(now),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree" as const,
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: input.file ? `diff-${fileVersion}` : "",
                  diffHash: fileVersion,
                  truncated: false,
                  patchesDeferred: input.file === undefined,
                  files: [
                    {
                      path: "a.ts",
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fileVersion,
                    },
                  ],
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const review = createReviewEnvironmentAtoms(harness.runtime);
    const previewTarget = {
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: { cwd: "/project", sourceKind: "working-tree", metadataOnly: true },
    } as const;
    const preview = review.diffPreview(previewTarget);
    const patch = review.diffFilePatch({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: {
        request: {
          cwd: "/project",
          sourceKind: "working-tree",
          file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
        },
        cacheKey: "a.ts",
        preview: previewTarget.input,
      },
    });
    const registry = yield* mountEnvironmentQuery(preview);
    yield* readEnvironmentQuery(registry, preview);

    // An automatic refresh is pending while the patch is first read at B.
    now = 1;
    registry.refresh(preview);
    yield* Deferred.await(previewStarted);
    now = 2;
    fileVersion = "B";
    registry.mount(patch);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-B");

    // The file returns to A, then the user clicks Refresh while the preview still waits.
    now = 3;
    fileVersion = "A";
    review.markDiffPreviewUserRefresh(registry, previewTarget);
    registry.refresh(preview);
    yield* Deferred.succeed(releasePreview, undefined);
    yield* readEnvironmentQuery(registry, preview);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-A");
    expect(patchReads).toBe(2);

    now = 4;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(2);
  }),
);

it.effect(
  "merges completionDelta unchanged, append-files, and legacy pass-2 preview responses",
  () =>
    Effect.gen(function* () {
      const requests: ReviewDiffPreviewInput[] = [];
      const trackedFile = {
        path: "m-tracked.ts",
        previousPath: null,
        additions: 2,
        deletions: 1,
        fingerprint: "fp-m",
      };
      const untrackedFile = {
        path: "a-untracked.ts",
        previousPath: null,
        additions: 3,
        deletions: 0,
        fingerprint: "fp-a",
      };
      let mode: "unchanged" | "append-files" | "legacy" = "unchanged";
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.sync((): ReviewDiffPreviewResult => {
              requests.push(input);
              if (input.trackedOnly) {
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(100),
                  incomplete: true,
                  completionToken: `token-${mode}`,
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree",
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: "",
                      diffHash: "tracked-hash",
                      truncated: false,
                      patchesDeferred: true,
                      files: [trackedFile],
                    },
                  ],
                };
              }
              if (mode === "unchanged") {
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(200),
                  completionMode: "unchanged",
                  sources: [],
                };
              }
              if (mode === "append-files") {
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(300),
                  completionMode: "append-files",
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree",
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: "",
                      diffHash: "merged-hash",
                      truncated: false,
                      patchesDeferred: true,
                      files: [untrackedFile],
                    },
                  ],
                };
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(400),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree",
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: "legacy-hash",
                    truncated: false,
                    patchesDeferred: true,
                    files: [untrackedFile, trackedFile],
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);

      const readForCwd = (cwd: string) =>
        Effect.gen(function* () {
          const atom = review.diffPreview({
            environmentId: QUERY_ENVIRONMENT.environmentId,
            input: { cwd, sourceKind: "working-tree", metadataOnly: true },
          });
          const registry = yield* mountEnvironmentQuery(atom);
          return yield* readEnvironmentQuery(registry, atom);
        });

      mode = "unchanged";
      const unchanged = yield* readForCwd("/project-unchanged");
      expect(unchanged.incomplete).toBeUndefined();
      expect(unchanged.completionToken).toBeUndefined();
      expect(unchanged.generatedAt).toEqual(DateTime.makeUnsafe(200));
      expect(unchanged.sources[0]!.files).toEqual([trackedFile]);
      expect(requests.slice(0, 2)).toEqual([
        {
          cwd: "/project-unchanged",
          sourceKind: "working-tree",
          metadataOnly: true,
          includeFileFingerprints: true,
          trackedOnly: true,
        },
        {
          cwd: "/project-unchanged",
          sourceKind: "working-tree",
          metadataOnly: true,
          includeFileFingerprints: true,
          completionToken: "token-unchanged",
          completionDelta: true,
        },
      ]);

      mode = "append-files";
      const appended = yield* readForCwd("/project-append");
      expect(appended.incomplete).toBeUndefined();
      expect(appended.completionToken).toBeUndefined();
      expect(appended.generatedAt).toEqual(DateTime.makeUnsafe(300));
      expect(appended.sources[0]!.diffHash).toBe("merged-hash");
      expect(appended.sources[0]!.files).toEqual([untrackedFile, trackedFile]);

      mode = "legacy";
      const legacy = yield* readForCwd("/project-legacy");
      expect(legacy.incomplete).toBeUndefined();
      expect(legacy.sources[0]!.diffHash).toBe("legacy-hash");
      expect(legacy.sources[0]!.files).toEqual([untrackedFile, trackedFile]);
    }),
);

describe("preview event subscriptions", () => {
  it.effect("delivers every open and close when RPC events arrive in batches", () =>
    Effect.gen(function* () {
      const opened: PreviewEvent[] = ["thread-a", "thread-b"].map((threadId, index) => ({
        type: "opened",
        threadId,
        tabId: `tab-${index}`,
        serverEpoch: "epoch-1",
        revision: index + 1,
        createdAt: "2026-10-02T00:00:00.000Z",
        snapshot: {
          threadId,
          tabId: `tab-${index}`,
          navStatus: { _tag: "Idle" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-10-02T00:00:00.000Z",
        },
      }));
      const closed: PreviewEvent[] = opened.map((event, index) => ({
        type: "closed",
        threadId: event.threadId,
        tabId: event.tabId,
        serverEpoch: event.serverEpoch,
        revision: opened.length + index + 1,
        createdAt: event.createdAt,
      }));
      const releaseEvents = yield* Deferred.make<void>();
      // Each iterable is one RPC chunk; separate emissions would hide lost events.
      const stream = Stream.fromEffect(Deferred.await(releaseEvents)).pipe(
        Stream.flatMap(() =>
          Stream.fromIterable(opened).pipe(
            Stream.concat(Stream.fromIterable(closed)),
            Stream.concat(Stream.never),
          ),
        ),
      );
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
        rpcSession: {
          client: { [WS_METHODS.subscribePreviewEvents]: () => stream },
        } as unknown as RpcSession.RpcSession,
      });
      const atom = createPreviewEnvironmentAtoms(harness.runtime).events({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: {},
      });
      const registry = AtomRegistry.make();
      const observed: PreviewEvent[] = [];
      const sawLast = yield* Deferred.make<void>();
      const unsubscribe = registry.subscribe(
        atom,
        (result) => {
          if (!AsyncResult.isSuccess(result)) return;
          observed.push(result.value);
          if (result.value === closed[closed.length - 1]) {
            Deferred.doneUnsafe(sawLast, Exit.void);
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubscribe();
          registry.dispose();
        }),
      );

      yield* Deferred.succeed(releaseEvents, undefined);
      yield* Deferred.await(sawLast);
      expect(observed).toEqual([...opened, ...closed]);
    }),
  );
});

describe("finite environment subscription lifecycle", () => {
  it.effect(
    "exposes early values and settles on the terminal value without waiting for a reconnect",
    () =>
      Effect.gen(function* () {
        const releaseFinal = yield* Deferred.make<void>();
        const sawEarly = yield* Deferred.make<void>();
        const sawFinal = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const stream = Stream.concat(
          Stream.succeed({ complete: false, count: 1 }),
          Stream.fromEffect(
            Deferred.await(releaseFinal).pipe(Effect.as({ complete: true, count: 123 })),
          ),
        ).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)));
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          followStream: (_environmentId: EnvironmentId, source: typeof stream) =>
            Stream.concat(source, Stream.never),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const family = createEnvironmentSubscriptionAtomFamily(runtime, {
          label: "test.finite-subscription",
          subscribe: () => stream,
          completeWhen: (value) => value.complete,
          idleTtlMs: 0,
        });
        const atom = family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined });
        const registry = AtomRegistry.make();
        const observed: Array<
          AsyncResult.AsyncResult<{ complete: boolean; count: number }, unknown>
        > = [];
        const unsubscribe = registry.subscribe(
          atom,
          (result) => {
            observed.push(result);
            if (AsyncResult.isSuccess(result)) {
              if (!result.value.complete) Deferred.doneUnsafe(sawEarly, Exit.void);
              if (result.value.complete && !result.waiting)
                Deferred.doneUnsafe(sawFinal, Exit.void);
            }
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribe();
            registry.dispose();
          }),
        );
        yield* Deferred.await(sawEarly);
        const early = registry.get(atom);
        expect(AsyncResult.isSuccess(early) && early.value.count).toBe(1);
        expect(early.waiting).toBe(true);
        yield* Deferred.succeed(releaseFinal, undefined);
        yield* Deferred.await(sawFinal);
        yield* Deferred.await(closed);
        const final = registry.get(atom);
        expect(AsyncResult.isSuccess(final) && final.value.count).toBe(123);
        expect(final.waiting).toBe(false);
        expect(observed.some((result) => AsyncResult.isFailure(result))).toBe(false);
      }),
  );
  it.effect(
    "surfaces a decode defect from a finite RPC subscription instead of resubscribing",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const firstSubscribed = yield* Deferred.make<void>();
          const resubscribed = yield* Deferred.make<void>();
          const surfaced = yield* Deferred.make<Cause.Cause<unknown>>();
          let subscriptions = 0;
          // Mirrors RpcClient, which decodes each chunk with `Effect.orDie`.
          const decodeDefect = decodeNumber("not a number").pipe(Effect.orDie);
          const client = {
            [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: () => {
              subscriptions += 1;
              Deferred.doneUnsafe(subscriptions === 1 ? firstSubscribed : resubscribed, Exit.void);
              return Stream.fromEffect(decodeDefect).pipe(Stream.drain);
            },
          } as unknown as WsRpcProtocolClient;
          const rpcSession = {
            client,
            initialConfig: Effect.never,
            subscribeServerConfig: () => Stream.never,
            ready: Effect.void,
            probe: Effect.void,
            closed: Effect.never,
          } as unknown as RpcSession.RpcSession;
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: QUERY_ENVIRONMENT,
            state: yield* SubscriptionRef.make(queryConnectionState()),
            session: yield* SubscriptionRef.make(Option.some(rpcSession)),
            prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
            followStream: (_environmentId: EnvironmentId, stream: Stream.Stream<unknown>) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          // Atoms run their own fibers; share the test clock so a pending retry is driven by it.
          const runtime = Atom.runtime(
            Layer.mergeAll(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
              Layer.succeed(Clock.Clock, yield* Clock.Clock),
            ),
          );
          // Same options as the progressive thread find in orchestration.ts.
          const family = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
            label: "test.finite-rpc-subscription",
            tag: ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
            completeWhen: (result) => result.complete !== false,
            idleTtlMs: 0,
          });
          const atom = family({
            environmentId: QUERY_ENVIRONMENT.environmentId,
            input: {} as never,
          });
          const registry = AtomRegistry.make();
          const unsubscribe = registry.subscribe(
            atom,
            (result) => {
              if (AsyncResult.isFailure(result))
                Deferred.doneUnsafe(surfaced, Exit.succeed(result.cause));
            },
            { immediate: true },
          );
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unsubscribe();
              registry.dispose();
            }),
          );
          yield* Deferred.await(firstSubscribed);
          // Lets any same-session retry run, so its resubscription can win the race below.
          yield* TestClock.adjust("1 minute");
          const outcome = yield* Effect.raceFirst(
            Deferred.await(surfaced).pipe(
              Effect.map((cause) => ({ _tag: "surfaced", cause }) as const),
            ),
            Deferred.await(resubscribed).pipe(Effect.as({ _tag: "resubscribed" } as const)),
          );

          expect(
            outcome._tag,
            "finite subscription resubscribed after a decode defect instead of failing its consumer",
          ).toBe("surfaced");
          if (outcome._tag === "surfaced") {
            expect(Cause.hasDies(outcome.cause)).toBe(true);
            expect(Schema.isSchemaError(Cause.squash(outcome.cause))).toBe(true);
          }
          expect(subscriptions).toBe(1);
        }),
      ),
  );
  it.effect.each([
    { completedTtlMs: undefined, subscriptions: 2 },
    { completedTtlMs: 60_000, subscriptions: 1 },
  ])(
    "reopening a completed subscription subscribes $subscriptions time(s) with completedTtlMs $completedTtlMs",
    ({ completedTtlMs, subscriptions }) =>
      Effect.gen(function* () {
        let subscribed = 0;
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          followStream: (_environmentId: EnvironmentId, source: Stream.Stream<unknown>) => source,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const family = createEnvironmentSubscriptionAtomFamily(runtime, {
          label: "test.completed-subscription",
          subscribe: () =>
            Stream.suspend(() => {
              subscribed += 1;
              return Stream.make({ complete: false }, { complete: true });
            }),
          completeWhen: (value) => value.complete,
          idleTtlMs: 0,
          ...(completedTtlMs === undefined ? {} : { completedTtlMs }),
        });
        const atom = family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined });
        // Flushed after each close: idle removals have run by the time a user reopens a row.
        const scheduled: Array<() => void> = [];
        const registry = AtomRegistry.make({
          scheduleTask: (task) => {
            scheduled.push(task);
            return () => undefined;
          },
        });
        const open = Effect.gen(function* () {
          const settled = yield* Deferred.make<boolean>();
          const unsubscribe = registry.subscribe(
            atom,
            (result) => {
              if (AsyncResult.isSuccess(result) && !result.waiting) {
                Deferred.doneUnsafe(settled, Exit.succeed(result.value.complete));
              }
            },
            { immediate: true },
          );
          const complete = yield* Deferred.await(settled);
          unsubscribe();
          for (const task of scheduled.splice(0)) task();
          return complete;
        });

        expect(yield* open).toBe(true);
        expect(yield* open).toBe(true);
        expect(subscribed).toBe(subscriptions);
        registry.dispose();
      }),
  );
});

describe("environment query lifecycle", () => {
  it.effect(
    "terminal metadata retains known sessions until a new snapshot and keeps the manager identity",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(Effect.void);
        const started = yield* Queue.unbounded<void>();
        const events = yield* Queue.unbounded<TerminalMetadataStreamEvent>();
        const receivedCheckout = yield* Deferred.make<void>();
        const receivedEmpty = yield* Deferred.make<void>();
        const checkout: TerminalSummary = {
          threadId: "thread-1",
          terminalId: "terminal-1",
          cwd: "/repo/root/packages/app",
          worktreePath: null,
          status: "running",
          pid: 123,
          exitCode: null,
          exitSignal: null,
          hasRunningSubprocess: false,
          label: "Terminal 1",
          updatedAt: "2026-04-01T00:00:00.000Z",
        };
        const client = {
          [WS_METHODS.subscribeTerminalMetadata]: () =>
            Stream.fromEffect(Queue.offer(started, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
        } as unknown as RpcSession.RpcSession["client"];
        const session = { ...QUERY_RPC_SESSION, client };
        yield* SubscriptionRef.set(harness.supervisorSession, Option.some(session));
        const atoms = createTerminalEnvironmentAtoms(harness.runtime);
        const target = { environmentId: QUERY_ENVIRONMENT.environmentId, input: null };
        const atom = atoms.metadata(target);
        const feed = atoms.metadataFeed(target);
        const registry = AtomRegistry.make();
        const observed: Array<ReadonlyArray<TerminalSummary>> = [];
        const unsubscribe = registry.subscribe(
          atom,
          (result) => {
            if (!AsyncResult.isSuccess(result)) return;
            observed.push(result.value);
            if (result.value.length > 0) Deferred.doneUnsafe(receivedCheckout, Exit.void);
            else Deferred.doneUnsafe(receivedEmpty, Exit.void);
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribe();
            registry.dispose();
          }),
        );

        yield* Queue.take(started);
        expect(selectEnvironmentQueryData(registry.get(atom))).toBeNull();
        expect(observed).toEqual([]);

        yield* Queue.offer(events, {
          type: "snapshot",
          terminals: [checkout],
          managerId: "manager-1",
        });
        yield* Deferred.await(receivedCheckout);
        expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([checkout]);
        const initialSnapshotId = selectEnvironmentQueryData(registry.get(feed))?.snapshotId;
        expect(initialSnapshotId).toBe("manager-1");

        yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...session }));
        yield* Queue.take(started);
        expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([checkout]);

        yield* SubscriptionRef.update(harness.streamGeneration, (generation) => generation + 1);
        yield* Queue.take(started);
        expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([checkout]);

        yield* Queue.offer(events, { type: "snapshot", terminals: [], managerId: "manager-1" });
        yield* Deferred.await(receivedEmpty);
        expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([]);
        expect(selectEnvironmentQueryData(registry.get(feed))?.snapshotId).toBe(initialSnapshotId);
      }),
  );

  it.effect("terminal attach resubscribes with resume only after the stream replied", () =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.void);
      const inputs = yield* Queue.unbounded<TerminalAttachInput>();
      const events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const received = yield* Deferred.make<void>();
      const client = {
        [WS_METHODS.terminalAttach]: (input: TerminalAttachInput) =>
          Stream.fromEffect(Queue.offer(inputs, input)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromQueue(events)),
          ),
      } as unknown as RpcSession.RpcSession["client"];
      const firstSession = { ...QUERY_RPC_SESSION, client };
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some(firstSession));
      const input = {
        threadId: "thread-1",
        terminalId: "terminal-1",
        cwd: "/tmp/project",
        restartIfNotRunning: true,
      };
      const sent = {
        ...input,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      };
      const atoms = createTerminalEnvironmentAtoms(harness.runtime);
      const registry = AtomRegistry.make();
      const atom = atoms.attach({ environmentId: QUERY_ENVIRONMENT.environmentId, input });
      const unmount = registry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version > 0) {
            Deferred.doneUnsafe(received, Exit.void);
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmount();
          registry.dispose();
        }),
      );

      expect(yield* Queue.take(inputs)).toEqual(sent);
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...firstSession }));
      expect(yield* Queue.take(inputs)).toEqual(sent);
      yield* Queue.offer(events, {
        type: "closed",
        threadId: input.threadId,
        terminalId: input.terminalId,
      });
      yield* Deferred.await(received);

      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...firstSession }));
      expect(yield* Queue.take(inputs)).toEqual({ ...sent, resume: true });
      // Catalog replacements rerun the same stream through followStream's switchMap.
      yield* SubscriptionRef.update(harness.streamGeneration, (generation) => generation + 1);
      expect(yield* Queue.take(inputs)).toEqual({ ...sent, resume: true });

      unmount();
      registry.dispose();
      const remountedRegistry = AtomRegistry.make();
      const remount = remountedRegistry.subscribe(atom, () => {}, { immediate: true });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          remount();
          remountedRegistry.dispose();
        }),
      );
      expect(yield* Queue.take(inputs)).toEqual(sent);
    }),
  );

  // The server sizes a shared PTY to every attached viewer, so a lingering attach pins its grid.
  it.effect.each([
    { name: "attach", method: WS_METHODS.terminalAttach },
    { name: "observe", method: WS_METHODS.terminalObserve },
  ] as const)("terminal $name detaches as soon as its last viewer leaves", ({ name, method }) =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.void);
      const attached = yield* Deferred.make<void>();
      const detached = yield* Deferred.make<void>();
      const client = {
        [method]: () =>
          Stream.fromEffect(Deferred.succeed(attached, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
            Stream.ensuring(Deferred.succeed(detached, undefined)),
          ),
      } as unknown as RpcSession.RpcSession["client"];
      yield* SubscriptionRef.set(
        harness.supervisorSession,
        Option.some({ ...QUERY_RPC_SESSION, client }),
      );
      const atoms = createTerminalEnvironmentAtoms(harness.runtime);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const unsubscribe = registry.subscribe(
        name === "attach"
          ? atoms.attach({
              environmentId: QUERY_ENVIRONMENT.environmentId,
              input: { threadId: "thread-1", terminalId: "terminal-1", cwd: "/tmp/project" },
            })
          : atoms.observe({
              environmentId: QUERY_ENVIRONMENT.environmentId,
              input: { threadId: "thread-1", terminalId: "terminal-1" },
            }),
        () => {},
        { immediate: true },
      );
      yield* Deferred.await(attached);

      unsubscribe();
      yield* Deferred.await(detached);
    }),
  );

  it.effect(
    "hides a session replacement, reports the relay backoff, and recovers on reconnect",
    () =>
      Effect.gen(function* () {
        const firstStarted = Latch.makeUnsafe();
        const failFirst = Latch.makeUnsafe();
        const firstSettled = Latch.makeUnsafe();
        const unavailable = new EnvironmentRpcUnavailableError({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          message: "Query environment is not connected.",
        });
        let executions = 0;
        const execute = Effect.suspend(() => {
          executions += 1;
          if (executions > 1) {
            return Effect.succeed("recovered");
          }
          firstStarted.openUnsafe();
          return failFirst.await.pipe(
            Effect.andThen(Effect.fail(unavailable)),
            Effect.ensuring(
              Effect.sync(() => {
                firstSettled.openUnsafe();
              }),
            ),
          );
        });
        const harness = yield* makeEnvironmentQueryHarness(execute);
        const registry = AtomRegistry.make();
        const observed: Array<AsyncResult.AsyncResult<string, unknown>> = [];
        const unsubscribe = registry.subscribe(
          harness.atom,
          (result) => {
            observed.push(result);
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribe();
            registry.dispose();
          }),
        );

        yield* firstStarted.await;
        yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
        yield* Effect.yieldNow;
        failFirst.openUnsafe();
        yield* firstSettled.await;
        yield* Effect.yieldNow;

        expect(observed.some(AsyncResult.isFailure)).toBe(false);

        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "preparing" }),
        );
        yield* Effect.yieldNow;
        const relayFailure = new ConnectionTransientError({
          reason: "transport",
          detail: "Relay session is reconnecting.",
        });
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({
            phase: "backoff",
            stage: null,
            lastFailure: relayFailure,
            retryAt: 1,
          }),
        );
        yield* Effect.yieldNow;
        // The query has never answered, so it reports why the environment is retrying.
        const backingOff = registry.get(harness.atom);
        expect(backingOff.waiting).toBe(false);
        expect(AsyncResult.isFailure(backingOff) && Cause.squash(backingOff.cause)).toBe(
          relayFailure,
        );

        yield* SubscriptionRef.set(harness.supervisorSession, Option.some(QUERY_RPC_SESSION));
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        yield* Effect.yieldNow;
        expect(
          yield* AtomRegistry.getResult(registry, harness.atom, {
            suspendOnWaiting: true,
          }),
        ).toBe("recovered");
      }),
  );

  it.effect("keeps a query pending when it loses its session before the atom sees the change", () =>
    Effect.gen(function* () {
      const firstStarted = Latch.makeUnsafe();
      const failFirst = Latch.makeUnsafe();
      const firstSettled = Latch.makeUnsafe();
      let executions = 0;
      const execute = Effect.suspend(() => {
        executions += 1;
        if (executions > 1) {
          return Effect.succeed("recovered");
        }
        firstStarted.openUnsafe();
        return failFirst.await.pipe(
          Effect.andThen(
            Effect.fail(
              new EnvironmentRpcUnavailableError({
                environmentId: QUERY_ENVIRONMENT.environmentId,
                message: "Query environment is not connected.",
              }),
            ),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              firstSettled.openUnsafe();
            }),
          ),
        );
      });
      const harness = yield* makeEnvironmentQueryHarness(execute);
      const registry = AtomRegistry.make();
      const observed: Array<AsyncResult.AsyncResult<string, unknown>> = [];
      const unsubscribe = registry.subscribe(
        harness.atom,
        (result) => {
          observed.push(result);
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubscribe();
          registry.dispose();
        }),
      );

      yield* firstStarted.await;
      // No yield before the failure: the request finds its session gone
      // before the atom has processed the session change.
      yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
      failFirst.openUnsafe();
      yield* firstSettled.await;
      yield* Effect.yieldNow;

      expect(observed.some(AsyncResult.isFailure)).toBe(false);

      yield* SubscriptionRef.set(harness.supervisorSession, Option.some(QUERY_RPC_SESSION));
      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("recovered");
      expect(observed.some(AsyncResult.isFailure)).toBe(false);
    }),
  );

  it.effect("fails a query that reports unavailable while its session is still live", () =>
    Effect.gen(function* () {
      const unavailable = new EnvironmentRpcUnavailableError({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        message: "The environment did not respond to the request.",
      });
      const harness = yield* makeEnvironmentQueryHarness(Effect.fail(unavailable));
      const registry = yield* mountEnvironmentQuery(harness.atom);

      const exit = yield* AtomRegistry.getResult(registry, harness.atom, {
        suspendOnWaiting: true,
      }).pipe(Effect.exit);

      expect(exit).toStrictEqual(Exit.fail(unavailable));
    }),
  );

  it.effect.each([
    {
      condition: "after a manual disconnect",
      state: queryConnectionState({
        desired: false,
        phase: "available",
        stage: null,
        attempt: 0,
      }),
      expectedFailure: null,
    },
    {
      condition: "while the environment is offline",
      state: queryConnectionState({
        network: "offline",
        phase: "offline",
        stage: null,
        lastFailure: OFFLINE_QUERY_FAILURE,
      }),
      expectedFailure: OFFLINE_QUERY_FAILURE,
    },
    {
      condition: "when connection recovery is blocked",
      state: queryConnectionState({
        phase: "blocked",
        stage: null,
        lastFailure: BLOCKED_QUERY_FAILURE,
      }),
      expectedFailure: BLOCKED_QUERY_FAILURE,
    },
  ] as const)("settles as unavailable $condition", ({ state, expectedFailure }) =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.succeed("connected"));
      const registry = yield* mountEnvironmentQuery(harness.atom);

      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("connected");

      yield* SubscriptionRef.set(harness.supervisorState, state);
      yield* Effect.yieldNow;

      const result = registry.get(harness.atom);
      expect(AsyncResult.isFailure(result)).toBe(true);
      expect(result.waiting).toBe(false);
      if (AsyncResult.isFailure(result) && expectedFailure !== null) {
        expect(Cause.squash(result.cause)).toBe(expectedFailure);
      }
    }),
  );

  it.effect.each([
    { phase: "backoff", stage: null, retryAt: 1 },
    { phase: "connecting", stage: "opening", retryAt: null },
  ] as const)(
    "settles a query it never answered while its environment retries ($phase)",
    (retrying) =>
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(Effect.succeed("connected"), {
          initialState: queryConnectionState({ ...retrying, lastFailure: OFFLINE_QUERY_FAILURE }),
        });
        const registry = yield* mountEnvironmentQuery(harness.atom);
        yield* Effect.yieldNow;

        const result = registry.get(harness.atom);
        expect(result.waiting).toBe(false);
        expect(AsyncResult.isFailure(result) && Cause.squash(result.cause)).toBe(
          OFFLINE_QUERY_FAILURE,
        );

        yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState());
        yield* Effect.yieldNow;
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("connected");
      }),
  );

  it.effect("a refresh started on a new session generation answers from that session", () =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.succeed("connected"), {
        initialState: queryConnectionState({
          phase: "backoff",
          stage: null,
          lastFailure: OFFLINE_QUERY_FAILURE,
          retryAt: 1,
        }),
      });
      const registry = yield* mountEnvironmentQuery(harness.atom);
      // Callers hold the failure a read got while the environment was retrying.
      const failed = yield* Effect.promise(() =>
        executeAtomQuery(registry, harness.atom, { reportFailure: false }),
      );
      expect(AsyncResult.isFailure(failed)).toBe(true);

      const answered = yield* Deferred.make<AsyncResult.AsyncResult<string, unknown>>();
      const sessionGeneration = environmentSessionGenerationAtom(
        harness.runtime,
        QUERY_ENVIRONMENT.environmentId,
      );
      const unmount = registry.mount(sessionGeneration);
      const unsubscribe = registry.subscribe(sessionGeneration, () => {
        void executeAtomQuery(registry, harness.atom, {
          refresh: true,
          reportFailure: false,
        }).then((result) => Deferred.doneUnsafe(answered, Effect.succeed(result)));
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubscribe();
          unmount();
        }),
      );
      yield* Effect.yieldNow;

      yield* SubscriptionRef.set(
        harness.supervisorSession,
        Option.some({} as RpcSession.RpcSession),
      );
      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      expect(yield* Deferred.await(answered)).toMatchObject({
        _tag: "Success",
        value: "connected",
      });
    }),
  );

  it.effect("keeps a genuine query failure settled while reconnecting", () =>
    Effect.gen(function* () {
      const expectedFailure = new TestQueryError({ message: "Query failed." });
      const firstStarted = Latch.makeUnsafe();
      const failFirst = Latch.makeUnsafe();
      const refreshStarted = Latch.makeUnsafe();
      const finishRefresh = Latch.makeUnsafe();
      let executions = 0;
      const execute = Effect.suspend(() => {
        executions += 1;
        if (executions === 1) {
          firstStarted.openUnsafe();
          return failFirst.await.pipe(Effect.andThen(Effect.fail(expectedFailure)));
        }
        refreshStarted.openUnsafe();
        return finishRefresh.await.pipe(Effect.as("recovered"));
      });
      const harness = yield* makeEnvironmentQueryHarness(execute);
      const registry = yield* mountEnvironmentQuery(harness.atom);

      yield* firstStarted.await;
      failFirst.openUnsafe();
      const initial = yield* AtomRegistry.getResult(registry, harness.atom, {
        suspendOnWaiting: true,
      }).pipe(Effect.exit);
      expect(Exit.isFailure(initial)).toBe(true);
      if (Exit.isFailure(initial)) {
        expect(Cause.squash(initial.cause)).toBe(expectedFailure);
      }

      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({ phase: "connecting", stage: "opening" }),
      );
      yield* Effect.yieldNow;

      const refreshing = registry.get(harness.atom);
      expect(AsyncResult.isFailure(refreshing)).toBe(true);
      expect(refreshing.waiting).toBe(true);
      if (AsyncResult.isFailure(refreshing)) {
        expect(Cause.squash(refreshing.cause)).toBe(expectedFailure);
      }

      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      yield* refreshStarted.await;
      finishRefresh.openUnsafe();
      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("recovered");
    }),
  );

  it.effect("does not refetch when the live socket answers a resume probe", () =>
    Effect.gen(function* () {
      let executions = 0;
      const harness = yield* makeEnvironmentQueryHarness(Effect.sync(() => (executions += 1)));
      const registry = yield* mountEnvironmentQuery(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);

      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({ confirmedResumes: 1 }),
      );
      yield* Effect.yieldNow;
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);
      expect(executions).toBe(1);
    }),
  );

  it.effect("retains the last successful value while reconnecting", () =>
    Effect.gen(function* () {
      const refreshStarted = Latch.makeUnsafe();
      const finishRefresh = Latch.makeUnsafe();
      let executions = 0;
      const execute = Effect.suspend(() => {
        executions += 1;
        if (executions === 1) {
          return Effect.succeed("cached");
        }
        refreshStarted.openUnsafe();
        return finishRefresh.await.pipe(Effect.as("updated"));
      });
      const harness = yield* makeEnvironmentQueryHarness(execute);
      const registry = yield* mountEnvironmentQuery(harness.atom);

      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("cached");

      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({ phase: "connecting", stage: "opening" }),
      );
      yield* Effect.yieldNow;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });

      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({
          phase: "backoff",
          stage: null,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Retrying.",
          }),
          retryAt: 1,
        }),
      );
      yield* Effect.yieldNow;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });

      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      yield* refreshStarted.await;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });

      finishRefresh.openUnsafe();
      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("updated");
    }),
  );

  it.effect("filesystem browse lists the directory afresh when a picker reopens it", () =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.void);
      const entry = (name: string): FilesystemBrowseEntry => ({
        name,
        fullPath: `/tmp/t3-11476-repro/${name}`,
      });
      let onDisk = [entry("existing")];
      const client = {
        [WS_METHODS.filesystemBrowse]: () =>
          Effect.sync(() => ({ parentPath: "/tmp/t3-11476-repro/", entries: onDisk })),
      } as unknown as RpcSession.RpcSession["client"];
      yield* SubscriptionRef.set(
        harness.supervisorSession,
        Option.some({ ...QUERY_RPC_SESSION, client }),
      );
      const atom = createFilesystemEnvironmentAtoms(harness.runtime).browse({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: { partialPath: "/tmp/t3-11476-repro/" },
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      // Stale-while-revalidate refreshes from a task on the registry scheduler;
      // queue behind it so the read sees the revalidation instead of racing it.
      const afterScheduledTasks = Effect.callback<void>((resume) => {
        registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
      });
      const listNames = afterScheduledTasks.pipe(
        Effect.andThen(readEnvironmentQuery(registry, atom)),
        Effect.map((result) => result.entries.map((browseEntry) => browseEntry.name)),
      );

      const closePicker = registry.mount(atom);
      expect(yield* listNames).toEqual(["existing"]);
      closePicker();
      // A closed picker stays closed past the registry's scheduled node
      // removal; a remount within the same tick keeps the live node.
      yield* afterScheduledTasks;

      onDisk = [entry("created-externally"), entry("existing")];
      registry.mount(atom);
      expect(yield* listNames).toEqual(["created-externally", "existing"]);
    }),
  );

  it.effect("refreshes on its trigger while read, and once on its next read when idle", () =>
    Effect.gen(function* () {
      let executions = 0;
      const trigger = Atom.make(0).pipe(Atom.keepAlive);
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => (executions += 1)),
        { refreshTrigger: trigger },
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const read = readEnvironmentQuery(registry, harness.atom);

      const unmount = registry.mount(harness.atom);
      expect(yield* read).toBe(1);
      registry.set(trigger, 1);
      expect(yield* read).toBe(2);

      unmount();
      registry.set(trigger, 2);
      registry.set(trigger, 3);
      expect(executions).toBe(2);

      expect(yield* read).toBe(3);
    }),
  );

  it.effect("stops interval polling and reconnect refetches while unmounted", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      let executions = 0;
      const trigger = Atom.make(0).pipe(Atom.keepAlive);
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => (executions += 1)),
        { refreshTrigger: trigger, refreshIntervalMs: 1_000, idleTtlMs: 60_000 },
      );
      const registry = AtomRegistry.make({
        scheduleTask: (task) => {
          let cancelled = false;
          queueMicrotask(() => {
            if (!cancelled) task();
          });
          return () => {
            cancelled = true;
          };
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const read = readEnvironmentQuery(registry, harness.atom);

      const unmount = registry.mount(harness.atom);
      expect(yield* read).toBe(1);

      vi.advanceTimersByTime(1_000);
      expect(yield* read).toBe(2);

      unmount();
      // Drain the microtask removal cascade (member -> active -> interval) while `cache` stays warm.
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      vi.advanceTimersByTime(5_000);
      expect(executions).toBe(2);

      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...QUERY_RPC_SESSION }));
      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      yield* Effect.yieldNow;
      expect(executions).toBe(2);

      const remount = registry.mount(harness.atom);
      expect(yield* read).toBe(3);

      // Unmount until cache idle TTL expires, mutate trigger while cold, then remount: must run once, not twice.
      remount();
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      vi.advanceTimersByTime(65_000);
      registry.set(trigger, 1);
      expect(executions).toBe(3);

      const coldRemount = registry.mount(harness.atom);
      yield* Effect.addFinalizer(() => Effect.sync(coldRemount));
      expect(yield* read).toBe(4);
      expect(executions).toBe(4);
    }),
  );

  it.effect("stops interval polling while only an idle reader above it keeps the query built", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      let executions = 0;
      const trigger = Atom.make(0).pipe(Atom.keepAlive);
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => (executions += 1)),
        { refreshTrigger: trigger, refreshIntervalMs: 1_000 },
      );
      // Pull request readers wrap their query like this to keep local patches across a remount.
      const reader = Atom.make((get) => get(harness.atom)).pipe(Atom.setIdleTTL(5 * 60_000));
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const read = readEnvironmentQuery(registry, reader);

      const first = registry.mount(reader);
      const second = registry.mount(reader);
      expect(yield* read).toBe(1);

      first();
      vi.advanceTimersByTime(1_000);
      expect(yield* read).toBe(2);

      second();
      vi.advanceTimersByTime(4_000);
      registry.set(trigger, 1);
      expect(executions).toBe(2);

      const remount = registry.mount(reader);
      yield* Effect.addFinalizer(() => Effect.sync(remount));
      expect(yield* read).toBe(3);
      vi.advanceTimersByTime(1_000);
      expect(yield* read).toBe(4);
    }),
  );

  it.effect("refetches a stale query on remount while another view keeps the cache live", () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      let contents = "before edit";
      let fetches = 0;
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => {
          fetches += 1;
          return contents;
        }),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const sidebar = harness.family(
        { environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined },
        "sidebar",
      );
      registry.mount(sidebar);
      const read = readEnvironmentQuery(registry, harness.atom);
      const remount = Effect.gen(function* () {
        const unmount = registry.mount(harness.atom);
        yield* Effect.yieldNow;
        const value = yield* read;
        unmount();
        yield* Effect.yieldNow;
        return value;
      });

      expect(yield* remount).toBe("before edit");
      contents = "after edit";

      // Inside the harness's 60s stale time: the cached value stands.
      now = 30_000;
      expect(yield* remount).toBe("before edit");
      expect(fetches).toBe(1);

      // Past the stale time, well inside the default 5 minute idle TTL.
      now = 61_000;
      expect(yield* remount).toBe("after edit");
      expect(yield* readEnvironmentQuery(registry, sidebar)).toBe("after edit");
      expect(fetches).toBe(2);
    }),
  );

  it.effect("keeps its cache when collected while unmounted, inside its stale time", () =>
    Effect.gen(function* () {
      NodeV8.setFlagsFromString("--expose-gc");
      const gc = NodeVM.runInNewContext("gc") as () => void;
      using _now = vi.spyOn(Date, "now").mockReturnValue(0);
      let fetches = 0;
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => {
          fetches += 1;
          return fetches;
        }),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      // `Atom.family` holds members weakly, so the test must hold none: another environment
      // than `harness.atom`'s, which the harness holds.
      const environmentId = EnvironmentId.make("unheld-environment");
      const query = () => harness.family({ environmentId, input: undefined });
      const first = new WeakRef(query());
      const remount = Effect.gen(function* () {
        const unmount = registry.mount(query());
        yield* Effect.yieldNow;
        const value = yield* readEnvironmentQuery(registry, query());
        unmount();
        return value;
      });
      // A WeakRef target survives until the current job ends, so collect after it.
      const collect = Effect.yieldNow.pipe(Effect.andThen(Effect.sync(gc)));

      expect(yield* remount).toBe(1);
      yield* collect;
      expect(yield* remount).toBe(1);
      yield* collect;
      expect(first.deref()).toBe(query());
      expect(fetches).toBe(1);
    }),
  );

  it.effect.each([true, false])("loads thread link metadata with server support %s", (supported) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project");
      const tag = supported
        ? ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata
        : ORCHESTRATION_V2_WS_METHODS.getThreadTitles;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
        rpcSession: {
          initialConfig: Effect.succeed({ threadLinkMetadata: supported }),
          client: {
            [tag]: () =>
              Effect.succeed(supported ? { fork: { title: "Fork", projectId } } : { fork: "Fork" }),
          },
        } as unknown as RpcSession.RpcSession,
      });
      const runtime = harness.runtime as unknown as Atom.AtomRuntime<
        EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient
      >;
      const atom = createOrchestrationEnvironmentAtoms(runtime).threadLinkMetadata({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: { threadIds: [ThreadId.make("fork")] },
      });
      const registry = yield* mountEnvironmentQuery(atom);
      expect(yield* readEnvironmentQuery(registry, atom)).toEqual({
        fork: { title: "Fork", projectId: supported ? projectId : null },
      });
    }),
  );

  it.effect("re-checks thread titles when one of their threads leaves the shell", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<Deferred.Deferred<Record<string, string>>>();
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
        rpcSession: {
          client: {
            [ORCHESTRATION_V2_WS_METHODS.getThreadTitles]: () =>
              Effect.gen(function* () {
                const answer = yield* Deferred.make<Record<string, string>>();
                yield* Queue.offer(requests, answer);
                return yield* Deferred.await(answer);
              }),
          },
        } as unknown as RpcSession.RpcSession,
      });
      const shellState = Atom.make<Pick<EnvironmentShellState, "removedAt">>({
        removedAt: new Map(),
      }).pipe(Atom.keepAlive);
      const removed = (entries: ReadonlyArray<readonly [string, number]>) => ({
        removedAt: new Map(entries.map(([id, sequence]) => [ThreadId.make(id), sequence])),
      });
      // Thread titles never use the HTTP client.
      const runtime = harness.runtime as unknown as Atom.AtomRuntime<
        EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient
      >;
      const atom = createOrchestrationEnvironmentAtoms(runtime, {
        shellState: () => shellState,
      }).threadTitles({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: { threadIds: [ThreadId.make("fork")] },
      });
      const registry = yield* mountEnvironmentQuery(atom);
      const settled: Array<Record<string, string>> = [];
      const unsubscribe = registry.subscribe(atom, (result) => {
        if (AsyncResult.isSuccess(result) && !result.waiting) settled.push(result.value);
      });
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

      yield* Deferred.succeed(yield* Queue.take(requests), { fork: "Fork" });
      expect(yield* readEnvironmentQuery(registry, atom)).toEqual({ fork: "Fork" });

      registry.set(shellState, removed([["other", 5]]));
      expect(registry.get(atom).waiting).toBe(false);

      // Archiving and then deleting the fork both remove it from the shell.
      registry.set(shellState, removed([["fork", 6]]));
      const beforeDelete = yield* Queue.take(requests);
      registry.set(shellState, removed([["fork", 7]]));
      const afterDelete = yield* Queue.take(requests);
      yield* Deferred.succeed(beforeDelete, { fork: "Fork" });
      yield* Deferred.succeed(afterDelete, {});
      expect(yield* readEnvironmentQuery(registry, atom)).toEqual({});
      expect(settled).toEqual([{ fork: "Fork" }, {}]);
    }),
  );

  it.effect("re-reads an open archive when a thread leaves the shell", () =>
    Effect.gen(function* () {
      const requests =
        yield* Queue.unbounded<Deferred.Deferred<OrchestrationV2ArchivedShellSnapshot>>();
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
        rpcSession: {
          client: {
            [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: () =>
              Effect.gen(function* () {
                const answer = yield* Deferred.make<OrchestrationV2ArchivedShellSnapshot>();
                yield* Queue.offer(requests, answer);
                return yield* Deferred.await(answer);
              }),
          },
        } as unknown as RpcSession.RpcSession,
      });
      const shellState = Atom.make<Pick<EnvironmentShellState, "removedAt">>({
        removedAt: new Map(),
      }).pipe(Atom.keepAlive);
      const runtime = harness.runtime as unknown as Atom.AtomRuntime<
        EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient
      >;
      const atom = createOrchestrationEnvironmentAtoms(runtime, {
        shellState: () => shellState,
      }).archivedShellSnapshot({ environmentId: QUERY_ENVIRONMENT.environmentId, input: {} });
      const page = (threads: OrchestrationV2ArchivedShellSnapshot["threads"]) => ({
        schemaVersion: 1,
        snapshotSequence: 1,
        projects: [v2Project],
        threads,
      });
      const registry = yield* mountEnvironmentQuery(atom);
      const archivedIds = Effect.map(readEnvironmentQuery(registry, atom), (snapshot) =>
        snapshot.threads.map((thread) => thread.id),
      );
      yield* Deferred.succeed(yield* Queue.take(requests), page([]));
      expect(yield* archivedIds).toEqual([]);

      // Another client archives the thread, then deletes it from the archive.
      registry.set(shellState, { removedAt: new Map([[v2ThreadId, 2]]) });
      expect(registry.get(atom).waiting).toBe(true);
      yield* Deferred.succeed(
        yield* Queue.take(requests),
        page([{ ...v2ThreadShell, archivedAt: v2Now }]),
      );
      expect(yield* archivedIds).toEqual([v2ThreadId]);
      registry.set(shellState, { removedAt: new Map([[v2ThreadId, 3]]) });
      yield* Deferred.succeed(yield* Queue.take(requests), page([]));
      expect(yield* archivedIds).toEqual([]);
    }),
  );
});

describe("executeAtomQuery", () => {
  it("keeps concurrent query results correlated to their atoms", async () => {
    const firstLatch = Latch.makeUnsafe();
    const secondLatch = Latch.makeUnsafe();
    const firstAtom = Atom.make(firstLatch.await.pipe(Effect.as("first")));
    const secondAtom = Atom.make(secondLatch.await.pipe(Effect.as("second")));
    const registry = AtomRegistry.make();

    const firstResult = executeAtomQuery(registry, firstAtom);
    const secondResult = executeAtomQuery(registry, secondAtom);

    secondLatch.openUnsafe();
    firstLatch.openUnsafe();

    const [first, second] = await Promise.all([firstResult, secondResult]);
    expect(first._tag).toBe("Success");
    expect(second._tag).toBe("Success");
    if (first._tag === "Success" && second._tag === "Success") {
      expect(first.value).toBe("first");
      expect(second.value).toBe("second");
    }

    registry.dispose();
  });

  it("settles when its caller aborts a waiting query", async () => {
    const registry = AtomRegistry.make();
    const controller = new AbortController();
    const resultPromise = executeAtomQuery(registry, Atom.make(Effect.never), {
      reportDefect: false,
      signal: controller.signal,
    });

    controller.abort();

    const result = await resultPromise;
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
    }
    registry.dispose();
  });
});

describe("runtime command runner", () => {
  const start = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.forkChild(Effect.exit(effect), { startImmediately: true });

  it.effect("fails the run with a defect when its lane key throws", () =>
    Effect.gen(function* () {
      const defect = new Error("invalid command key");
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.invalid-key",
        concurrency: {
          mode: "serial",
          key: () => {
            throw defect;
          },
        },
        execute: () => Effect.void,
      });
      const registry = AtomRegistry.make();

      const exit = yield* Effect.exit(command.run(registry, undefined));
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
      registry.dispose();
    }),
  );

  it.effect("stops a command when its caller is interrupted", () =>
    Effect.gen(function* () {
      const started = Latch.makeUnsafe();
      let stopped = false;
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.interrupt",
        execute: () =>
          Effect.sync(() => started.openUnsafe()).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                stopped = true;
              }),
            ),
          ),
      });
      const registry = AtomRegistry.make();

      const run = yield* start(command.run(registry, undefined));
      yield* started.await;
      yield* Fiber.interrupt(run);

      expect(stopped).toBe(true);
      registry.dispose();
    }),
  );

  it.effect("serializes a lane, and skips a queued command its caller stopped waiting for", () =>
    Effect.gen(function* () {
      const firstStarted = Latch.makeUnsafe();
      const firstLatch = Latch.makeUnsafe();
      const events: string[] = [];
      const runtime = Atom.runtime(Layer.empty);
      const scheduler = createAtomCommandScheduler();
      const concurrency = { mode: "serial" as const, key: () => "shared" };
      const firstCommand = createRuntimeCommand(runtime, {
        label: "test.first",
        scheduler,
        concurrency,
        execute: () =>
          Effect.sync(() => {
            events.push("first:start");
            firstStarted.openUnsafe();
          }).pipe(
            Effect.andThen(firstLatch.await),
            Effect.tap(() => Effect.sync(() => events.push("first:end"))),
          ),
      });
      const queuedCommand = createRuntimeCommand(runtime, {
        label: "test.queued",
        scheduler,
        concurrency,
        execute: (name: string) => Effect.sync(() => events.push(`${name}:start`)),
      });
      const registry = AtomRegistry.make();

      const first = yield* start(firstCommand.run(registry, undefined));
      yield* firstStarted.await;
      const abandoned = yield* start(queuedCommand.run(registry, "abandoned"));
      const third = yield* start(queuedCommand.run(registry, "third"));
      yield* Fiber.interrupt(abandoned);
      expect(events).toEqual(["first:start"]);

      firstLatch.openUnsafe();
      yield* Fiber.join(first);
      yield* Fiber.join(third);
      expect(events).toEqual(["first:start", "first:end", "third:start"]);
      registry.dispose();
    }),
  );

  it.effect("releases a shared scheduler lane before the outer command finishes", () =>
    Effect.gen(function* () {
      const handoffStarted = Latch.makeUnsafe();
      const handoffComplete = Latch.makeUnsafe();
      const resumeComplete = Latch.makeUnsafe();
      const runtime = Atom.runtime(Layer.empty);
      const scheduler = createAtomCommandScheduler();
      const concurrency = { mode: "serial" as const, key: () => "shared" };
      const updateCommand = createRuntimeCommand(runtime, {
        label: "test.update",
        execute: (_input: void, registry) =>
          scheduler
            .schedule(
              registry,
              concurrency,
              undefined,
              Effect.sync(() => handoffStarted.openUnsafe()).pipe(
                Effect.andThen(handoffComplete.await),
              ),
            )
            .pipe(Effect.andThen(resumeComplete.await)),
      });
      const configCommand = createRuntimeCommand(runtime, {
        label: "test.config",
        scheduler,
        concurrency,
        execute: () => Effect.succeed("configured"),
      });
      const registry = AtomRegistry.make();

      const update = yield* start(updateCommand.run(registry, undefined));
      yield* handoffStarted.await;
      const config = yield* start(configCommand.run(registry, undefined));
      handoffComplete.openUnsafe();

      expect(yield* Fiber.join(config)).toEqual(Exit.succeed("configured"));
      resumeComplete.openUnsafe();
      expect(Exit.isSuccess(yield* Fiber.join(update))).toBe(true);
      registry.dispose();
    }),
  );

  it.effect("keeps an outer reconnect observer alive after a scheduled handoff returns", () =>
    Effect.gen(function* () {
      const commitStarting = yield* Deferred.make<void>();
      const observerArmed = yield* Deferred.make<void>();
      const reconnected = yield* Deferred.make<void>();
      const states = yield* Queue.unbounded<{ readonly phase: string }>();
      yield* Queue.offer(states, { phase: "connected" });
      const scheduler = createAtomCommandScheduler();
      const concurrency = { mode: "serial" as const, key: () => "shared" };
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.desktop-update-handoff",
        execute: (_input: void, registry) =>
          Effect.gen(function* () {
            yield* Deferred.await(commitStarting).pipe(
              Effect.andThen(
                Stream.fromQueue(states).pipe(
                  Stream.tap(() => Deferred.succeed(observerArmed, undefined)),
                  Stream.dropWhile((state) => state.phase === "connected"),
                  Stream.filter((state) => state.phase === "connected"),
                  Stream.runHead,
                ),
              ),
              Effect.andThen(Deferred.succeed(reconnected, undefined)),
              Effect.forkChild,
            );
            yield* scheduler.schedule(
              registry,
              concurrency,
              undefined,
              Deferred.succeed(commitStarting, undefined).pipe(
                Effect.andThen(Deferred.await(observerArmed)),
              ),
            );
            yield* Queue.offer(states, { phase: "backoff" });
            yield* Queue.offer(states, { phase: "connected" });
            yield* Deferred.await(reconnected);
          }),
      });
      const registry = AtomRegistry.make();

      yield* command.run(registry, undefined);
      registry.dispose();
    }),
  );

  it.effect("shares a single-flight run, which stops once its last caller stops waiting", () =>
    Effect.gen(function* () {
      const started = Latch.makeUnsafe();
      let executions = 0;
      let stopped = false;
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.single-flight",
        concurrency: { mode: "singleFlight", key: (key: string) => key },
        execute: () =>
          Effect.sync(() => {
            executions++;
            started.openUnsafe();
          }).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                stopped = true;
              }),
            ),
          ),
      });
      const registry = AtomRegistry.make();

      const first = yield* start(command.run(registry, "same"));
      const second = yield* start(command.run(registry, "same"));
      yield* started.await;
      yield* Fiber.interrupt(first);
      expect({ executions, stopped }).toEqual({ executions: 1, stopped: false });

      yield* Fiber.interrupt(second);
      expect(stopped).toBe(true);
      registry.dispose();
    }),
  );

  it.effect("gives every single-flight caller the shared result", () =>
    Effect.gen(function* () {
      const latch = Latch.makeUnsafe();
      let executions = 0;
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.single-flight",
        concurrency: { mode: "singleFlight", key: (key: string) => key },
        execute: () =>
          Effect.sync(() => executions++).pipe(Effect.andThen(latch.await), Effect.as("done")),
      });
      const registry = AtomRegistry.make();

      const first = yield* start(command.run(registry, "same"));
      const second = yield* start(command.run(registry, "same"));
      latch.openUnsafe();

      expect(yield* Fiber.join(first)).toEqual(Exit.succeed("done"));
      expect(yield* Fiber.join(second)).toEqual(Exit.succeed("done"));
      expect(executions).toBe(1);
      registry.dispose();
    }),
  );

  it.effect("coalesces queued latest-value commands, and drops one nobody waits for", () =>
    Effect.gen(function* () {
      const firstStarted = Latch.makeUnsafe();
      const firstLatch = Latch.makeUnsafe();
      const executed: number[] = [];
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.latest",
        concurrency: { mode: "latest", key: () => "shared" },
        execute: (value: number) =>
          Effect.sync(() => {
            executed.push(value);
            firstStarted.openUnsafe();
          }).pipe(Effect.andThen(value === 1 ? firstLatch.await : Effect.void), Effect.as(value)),
      });
      const registry = AtomRegistry.make();

      const first = yield* start(command.run(registry, 1));
      yield* firstStarted.await;
      const second = yield* start(command.run(registry, 2));
      const third = yield* start(command.run(registry, 3));
      firstLatch.openUnsafe();

      expect(yield* Fiber.join(first)).toEqual(Exit.succeed(1));
      expect(yield* Fiber.join(second)).toEqual(Exit.succeed(3));
      expect(yield* Fiber.join(third)).toEqual(Exit.succeed(3));
      expect(executed).toEqual([1, 3]);

      firstLatch.closeUnsafe();
      const running = yield* start(command.run(registry, 1));
      const abandoned = yield* start(command.run(registry, 4));
      yield* Fiber.interrupt(abandoned);
      firstLatch.openUnsafe();
      yield* Fiber.join(running);
      expect(executed).toEqual([1, 3, 1]);
      registry.dispose();
    }),
  );
});

describe("persisted environment queries", () => {
  it.effect("keeps an in-memory cached page pending until revalidation settles", () =>
    Effect.gen(function* () {
      const refreshStarted = Latch.makeUnsafe();
      const finishRefresh = Latch.makeUnsafe();
      let executions = 0;
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.suspend(() => {
          if (++executions === 1) return Effect.succeed("cached");
          refreshStarted.openUnsafe();
          return finishRefresh.await.pipe(Effect.as("fresh"));
        }),
        { persistence: { load: () => Effect.succeedNone, save: () => Effect.void } },
      );
      const registry = yield* mountEnvironmentQuery(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("cached");
      registry.refresh(harness.atom);
      yield* refreshStarted.await;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });
      finishRefresh.openUnsafe();
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("fresh");
    }),
  );

  it.effect(
    "restores cached data in a new registry while offline, then refreshes on reconnect",
    () =>
      Effect.gen(function* () {
        let saved = Option.none<string>();
        const saves = yield* Queue.unbounded<string>();
        const persistence: QueryPersistence<string> = {
          load: () => Effect.sync(() => saved),
          save: (_environmentId, _key, value) =>
            Effect.sync(() => {
              saved = Option.some(value);
            }).pipe(Effect.andThen(Queue.offer(saves, value))),
        };
        const first = yield* makeEnvironmentQueryHarness(Effect.succeed("first"), {
          persistence,
        });
        const firstRegistry = yield* mountEnvironmentQuery(first.atom);
        expect(yield* readEnvironmentQuery(firstRegistry, first.atom)).toBe("first");
        expect(yield* Queue.take(saves)).toBe("first");

        const restarted = yield* makeEnvironmentQueryHarness(Effect.succeed("updated"), {
          persistence,
          initialState: queryConnectionState({ phase: "offline", network: "offline" }),
        });
        const registry = yield* mountEnvironmentQuery(restarted.atom);
        expect(yield* readEnvironmentQuery(registry, restarted.atom)).toBe("first");
        yield* SubscriptionRef.set(restarted.supervisorState, queryConnectionState());
        yield* Effect.yieldNow;
        expect(yield* readEnvironmentQuery(registry, restarted.atom)).toBe("updated");
        expect(yield* Queue.take(saves)).toBe("updated");
      }),
  );

  it.effect("answers readers while its save is pending, and ends the save with the query", () =>
    Effect.gen(function* () {
      const saveEnded = Latch.makeUnsafe();
      const harness = yield* makeEnvironmentQueryHarness(Effect.succeed("fresh"), {
        persistence: {
          load: () => Effect.succeedNone,
          // The registry's scheduler stops on dispose, so signal synchronously.
          save: () =>
            Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => saveEnded.openUnsafe()))),
        },
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const registry = yield* mountEnvironmentQuery(harness.atom);
          expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("fresh");
        }),
      );
      yield* saveEnded.await;
    }),
  );

  it.effect("hands each server answer to onAnswer before readers see it", () =>
    Effect.gen(function* () {
      const answers: Array<readonly [string, string | null]> = [];
      let served = 0;
      const recorded = Atom.make<string | null>(null).pipe(Atom.keepAlive);
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => `answer-${++served}`),
        {
          onAnswer: (_target, value, registry) =>
            Effect.sync(() => {
              answers.push([value, registry.get(recorded)]);
              registry.set(recorded, value);
            }),
        },
      );
      const registry = yield* mountEnvironmentQuery(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("answer-1");
      expect(registry.get(recorded)).toBe("answer-1");
      registry.refresh(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("answer-2");
      expect(answers).toEqual([
        ["answer-1", null],
        ["answer-2", "answer-1"],
      ]);
    }),
  );

  it.effect("does not hand a value restored from persistence to onAnswer", () =>
    Effect.gen(function* () {
      const answers: Array<string> = [];
      const harness = yield* makeEnvironmentQueryHarness(Effect.succeed("server"), {
        persistence: { load: () => Effect.succeedSome("cached"), save: () => Effect.void },
        initialState: queryConnectionState({ phase: "offline", network: "offline" }),
        onAnswer: (_target, value) => Effect.sync(() => answers.push(value)),
      });
      const registry = yield* mountEnvironmentQuery(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("cached");
      expect(answers).toEqual([]);
      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState());
      yield* Effect.yieldNow;
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("server");
      expect(answers).toEqual(["server"]);
    }),
  );

  it.effect("keeps cached content available when revalidation fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.fail(new TestQueryError({ message: "failed" })),
        {
          persistence: { load: () => Effect.succeedSome("cached"), save: () => Effect.void },
        },
      );
      const registry = yield* mountEnvironmentQuery(harness.atom);
      yield* Effect.result(readEnvironmentQuery(registry, harness.atom));
      expect(AsyncResult.getOrElse(registry.get(harness.atom), () => null)).toBe("cached");
    }),
  );
});

describe("atomCommandFailureMessage", () => {
  class RefusedError extends Schema.TaggedError<RefusedError>()("RefusedError", {
    message: Schema.String,
  }) {}

  it("shows a tagged error's message without its class name", () => {
    const cause = Cause.fail(new RefusedError({ message: "The peer refused." }));

    expect(String(squashAtomCommandFailure({ cause }))).toBe("RefusedError: The peer refused.");
    expect(atomCommandFailureMessage({ cause })).toBe("The peer refused.");
  });

  it("falls back to the error's text when it has no message", () => {
    expect(atomCommandFailureMessage({ cause: Cause.fail(42) })).toBe("42");
  });
});
