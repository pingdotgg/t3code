import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  EnvironmentId,
  type ReviewDiffPreviewInput,
  type PreviewEvent,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalMetadataStreamEvent,
  type TerminalSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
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
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";
import { createPreviewEnvironmentAtoms } from "./preview.ts";
import type { QueryPersistence } from "./queryPersistence.ts";
import { createTerminalEnvironmentAtoms } from "./terminal.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentQueryAtomFamily,
  selectEnvironmentQueryData,
  createEnvironmentSubscriptionAtomFamily,
  createRuntimeCommand,
  type QueryAnswerHandler,
} from "./runtime.ts";

const QUERY_ENVIRONMENT = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("query-environment"),
  label: "Query environment",
  httpBaseUrl: "https://query.example.test",
  wsBaseUrl: "wss://query.example.test",
});

const QUERY_RPC_SESSION = {} as RpcSession.RpcSession;

class TestQueryError extends Schema.TaggedError<TestQueryError>()("TestQueryError", {
  message: Schema.String,
}) {}

const OFFLINE_QUERY_FAILURE = new ConnectionTransientError({
  reason: "transport",
  detail: "Relay is unavailable.",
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

const makeEnvironmentQueryHarness = Effect.fn("TestEnvironmentQuery.makeHarness")(function* <A, E>(
  execute: Effect.Effect<A, E>,
  {
    refreshTrigger,
    refreshIntervalMs,
    staleTimeMs,
    idleTtlMs,
    persistence,
    initialState,
    rpcSession,
    isFinal,
    onAnswer,
  }: {
    readonly refreshTrigger?: Atom.Atom<unknown>;
    readonly refreshIntervalMs?: number;
    readonly staleTimeMs?: number;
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
    Option.some(rpcSession ?? QUERY_RPC_SESSION),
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
    staleTimeMs: staleTimeMs ?? 60_000,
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

// Drain registry cleanup in microtasks so fake query intervals cannot overtake
// native setImmediate disposal when the clock advances by several intervals.
const makeTimerQueryRegistry = () =>
  AtomRegistry.make({
    scheduleTask: (run) => {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) run();
      });
      return () => {
        cancelled = true;
      };
    },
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

it.effect("does not re-read a file patch read while its preview was revalidating", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const previewStarted = yield* Deferred.make<void>();
    const releasePreview = yield* Deferred.make<void>();
    let previewReads = 0;
    let patchReads = 0;
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.gen(function* () {
            if (input.file) patchReads += 1;
            else if (++previewReads > 1) {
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
                  diff: "",
                  diffHash: "same",
                  truncated: false,
                  patchesDeferred: true,
                  files: [{ path: "a.ts", previousPath: null, additions: 1, deletions: 0 }],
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
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(1);

    yield* Deferred.succeed(releasePreview, undefined);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(1);

    // A revalidation requested after the patch was read still refreshes it.
    now = 1;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(2);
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
  it.effect("terminal attach detaches as soon as its last viewer leaves", () =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.void);
      const attached = yield* Deferred.make<void>();
      const detached = yield* Deferred.make<void>();
      const client = {
        [WS_METHODS.terminalAttach]: () =>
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
        atoms.attach({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: { threadId: "thread-1", terminalId: "terminal-1", cwd: "/tmp/project" },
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

  it.effect.each(["interval", "interval and signal"] as const)(
    "polls only for real readers and retains cached reopen with %s",
    (mode) =>
      Effect.scoped(
        Effect.gen(function* () {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
          const registry = makeTimerQueryRegistry();
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              registry.dispose();
              vi.useRealTimers();
            }),
          );
          let executions = 0;
          const answers = yield* Queue.make<number>();
          const trigger = Atom.make(0).pipe(Atom.keepAlive);
          const harness = yield* makeEnvironmentQueryHarness(
            Effect.promise(() => Promise.resolve(++executions)).pipe(
              Effect.tap((value) => Queue.offer(answers, value)),
            ),
            {
              staleTimeMs: 0,
              refreshIntervalMs: 10_000,
              ...(mode === "interval" ? {} : { refreshTrigger: trigger }),
            },
          );
          const read = readEnvironmentQuery(registry, harness.atom);
          const first = registry.mount(harness.atom);
          const sidebar = harness.family(
            { environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined },
            "sidebar",
          );
          const second = registry.mount(sidebar);
          expect(yield* Queue.take(answers)).toBe(1);
          expect(yield* read).toBe(1);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
          expect(yield* Queue.take(answers)).toBe(2);
          expect(yield* read).toBe(2);
          expect(executions).toBe(2);
          first();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
          expect(yield* Queue.take(answers)).toBe(3);
          expect(yield* read).toBe(3);

          second();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
          expect(executions).toBe(3);

          const remount = registry.mount(harness.atom);
          expect(selectEnvironmentQueryData(registry.get(harness.atom))).toBe(3);
          expect(yield* Queue.take(answers)).toBe(4);
          expect(yield* read).toBe(4);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
          expect(yield* Queue.take(answers)).toBe(5);
          expect(yield* read).toBe(5);
          if (mode === "interval and signal") {
            registry.set(trigger, 1);
            expect(yield* Queue.take(answers)).toBe(6);
            expect(yield* read).toBe(6);
          }
          const beforeIdle = executions;
          remount();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          if (mode === "interval and signal") {
            registry.set(trigger, 2);
            registry.set(trigger, 3);
          }
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
          expect(executions).toBe(beforeIdle);
          const finalMount = registry.mount(harness.atom);
          expect(selectEnvironmentQueryData(registry.get(harness.atom))).toBe(beforeIdle);
          expect(yield* Queue.take(answers)).toBe(beforeIdle + 1);
          expect(yield* read).toBe(beforeIdle + 1);
          expect(executions).toBe(beforeIdle + 1);
          finalMount();
        }),
      ),
  );

  it.effect.each(
    (["sync", "async", "failure", "previous success"] as const).flatMap((completion) =>
      [0, 30_000].map((idleMs) => ({ completion, idleMs })),
    ),
  )(
    "revalidates once after an idle signal with $completion completion after $idleMs ms",
    ({ completion, idleMs }) =>
      Effect.scoped(
        Effect.gen(function* () {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
          const registry = makeTimerQueryRegistry();
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              registry.dispose();
              vi.useRealTimers();
            }),
          );
          let executions = 0;
          const trigger = Atom.make(0).pipe(Atom.keepAlive);
          const harness = yield* makeEnvironmentQueryHarness(
            Effect.suspend(() => {
              executions++;
              if (
                completion === "failure" ||
                (completion === "previous success" && executions > 1)
              ) {
                return Effect.fail(new TestQueryError({ message: "query failed" }));
              }
              return completion === "async"
                ? Effect.promise(() => Promise.resolve(executions))
                : Effect.succeed(executions);
            }),
            { refreshTrigger: trigger, refreshIntervalMs: 10_000, staleTimeMs: 0 },
          );
          const read = readEnvironmentQuery(registry, harness.atom).pipe(Effect.exit);
          const unmount = registry.mount(harness.atom);
          yield* read;
          expect(executions).toBe(1);
          unmount();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          registry.set(trigger, 1);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(idleMs));
          expect(executions).toBe(1);
          const remount = registry.mount(harness.atom);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          const result = yield* read;
          if (completion === "failure" || completion === "previous success") {
            expect(Exit.isFailure(result)).toBe(true);
            if (Exit.isFailure(result)) {
              expect(Cause.squash(result.cause)).toBeInstanceOf(TestQueryError);
            }
            expect(selectEnvironmentQueryData(registry.get(harness.atom))).toBe(
              completion === "previous success" ? 1 : null,
            );
          } else {
            expect(result).toEqual(Exit.succeed(2));
          }
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          expect(executions).toBe(2);
          remount();
        }),
      ),
  );

  it.effect.each([undefined, 10_000])(
    "retains a disposable idle signal alongside cached data (interval %s)",
    (refreshIntervalMs) =>
      Effect.scoped(
        Effect.gen(function* () {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
          const registry = makeTimerQueryRegistry();
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              registry.dispose();
              vi.useRealTimers();
            }),
          );
          let executions = 0;
          const trigger = Atom.make(0);
          const harness = yield* makeEnvironmentQueryHarness(
            Effect.sync(() => ++executions),
            {
              refreshTrigger: trigger,
              ...(refreshIntervalMs === undefined ? {} : { refreshIntervalMs }),
              staleTimeMs: 60_000,
            },
          );
          const read = readEnvironmentQuery(registry, harness.atom);
          const unmount = registry.mount(harness.atom);
          expect(yield* read).toBe(1);
          unmount();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          registry.set(trigger, 1);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
          registry.set(trigger, 2);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
          expect(executions).toBe(1);
          const remount = registry.mount(harness.atom);
          expect(yield* read).toBe(2);
          expect(executions).toBe(2);
          remount();
        }),
      ),
  );

  it.effect("revalidates cached data when remounted past its stale time", () =>
    Effect.scoped(
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const registry = makeTimerQueryRegistry();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            registry.dispose();
            vi.useRealTimers();
          }),
        );
        let executions = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => ++executions),
          { staleTimeMs: 60_000 },
        );
        const unmount = registry.mount(harness.atom);
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);
        unmount();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(61_000));
        const remount = registry.mount(harness.atom);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        expect(selectEnvironmentQueryData(registry.get(harness.atom))).toBe(2);
        expect(executions).toBe(2);
        remount();
      }),
    ),
  );

  it.effect("revalidates a polled query once when remounted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Registry tasks run only on flush, so a zero-delay timer can overtake a queued revalidation.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const queued: Array<() => void> = [];
        const registry = AtomRegistry.make({
          scheduleTask: (run) => {
            queued.push(run);
            return () => {
              const index = queued.indexOf(run);
              if (index >= 0) queued.splice(index, 1);
            };
          },
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            registry.dispose();
            vi.useRealTimers();
          }),
        );
        const flushTasks = () => {
          while (queued.length > 0) queued.shift()?.();
        };
        let executions = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => ++executions),
          { refreshIntervalMs: 10_000, staleTimeMs: 0 },
        );
        const unmount = registry.mount(harness.atom);
        flushTasks();
        expect(selectEnvironmentQueryData(registry.get(harness.atom))).toBe(1);
        unmount();
        flushTasks();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        const remount = registry.mount(harness.atom);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        flushTasks();
        expect(executions).toBe(2);
        remount();
      }),
    ),
  );

  it.effect("queries afresh once after a polled query's cache expires", () =>
    Effect.scoped(
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const registry = makeTimerQueryRegistry();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            registry.dispose();
            vi.useRealTimers();
          }),
        );
        let executions = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => ++executions),
          { refreshIntervalMs: 1_000, idleTtlMs: 5_000, staleTimeMs: 60_000 },
        );
        const read = readEnvironmentQuery(registry, harness.atom);
        const unmount = registry.mount(harness.atom);
        expect(yield* read).toBe(1);
        unmount();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
        expect(executions).toBe(1);
        const remount = registry.mount(harness.atom);
        expect(yield* read).toBe(2);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        expect(executions).toBe(2);
        remount();
      }),
    ),
  );

  it.effect.each([
    { refreshIntervalMs: 60_000, idleTtlMs: 5_000 },
    { refreshIntervalMs: 30 * 60_000, idleTtlMs: 60 * 60_000 },
  ])("stops polling independently of cache TTL ($idleTtlMs)", (options) =>
    Effect.scoped(
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const registry = makeTimerQueryRegistry();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            registry.dispose();
            vi.useRealTimers();
          }),
        );
        let executions = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => ++executions),
          { ...options, refreshTrigger: Atom.make(0).pipe(Atom.keepAlive) },
        );
        const unmount = registry.mount(harness.atom);
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(options.refreshIntervalMs));
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(2);
        unmount();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(3 * options.refreshIntervalMs));
        expect(executions).toBe(2);
      }),
    ),
  );

  it.effect("stops interval and signal refreshes for a final query result", () =>
    Effect.scoped(
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const registry = makeTimerQueryRegistry();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            registry.dispose();
            vi.useRealTimers();
          }),
        );
        let executions = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => ++executions),
          {
            refreshIntervalMs: 10_000,
            refreshTrigger: trigger,
            isFinal: (value) => value >= 2,
            staleTimeMs: 0,
          },
        );
        const unmount = registry.mount(harness.atom);
        const read = readEnvironmentQuery(registry, harness.atom);
        expect(yield* read).toBe(1);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
        expect(yield* read).toBe(2);
        registry.set(trigger, 1);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        expect(executions).toBe(2);
        expect(selectEnvironmentQueryData(registry.get(harness.atom))).toBe(2);
        unmount();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        const remount = registry.mount(harness.atom);
        expect(selectEnvironmentQueryData(registry.get(harness.atom))).toBe(2);
        expect(yield* read).toBe(2);
        expect(executions).toBe(2);
        registry.refresh(harness.atom);
        expect(yield* read).toBe(3);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        expect(executions).toBe(3);
        remount();
      }),
    ),
  );

  it.effect("cancels an obsolete periodic query when its session is replaced", () =>
    Effect.scoped(
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const registry = makeTimerQueryRegistry();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            registry.dispose();
            vi.useRealTimers();
          }),
        );
        let executions = 0;
        const pendingStarted = Latch.makeUnsafe();
        const pendingStopped = Latch.makeUnsafe();
        const finishObsolete = Latch.makeUnsafe();
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.suspend(() => {
            executions += 1;
            if (executions !== 2) return Effect.succeed(executions);
            pendingStarted.openUnsafe();
            return finishObsolete.await.pipe(
              Effect.as(-1),
              Effect.ensuring(Effect.sync(() => pendingStopped.openUnsafe())),
            );
          }),
          { refreshIntervalMs: 10_000, refreshTrigger: Atom.make(0).pipe(Atom.keepAlive) },
        );
        const observed: Array<AsyncResult.AsyncResult<number, unknown>> = [];
        const unmount = registry.subscribe(harness.atom, (result) => observed.push(result));
        const read = readEnvironmentQuery(registry, harness.atom);
        expect(yield* read).toBe(1);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
        yield* pendingStarted.await;
        yield* SubscriptionRef.set(
          harness.supervisorSession,
          Option.some({ ...QUERY_RPC_SESSION }),
        );
        expect(yield* read).toBe(3);
        yield* pendingStopped.await;
        finishObsolete.openUnsafe();
        expect(selectEnvironmentQueryData(registry.get(harness.atom))).toBe(3);
        expect(observed.some(AsyncResult.isFailure)).toBe(false);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
        expect(yield* read).toBe(4);
        unmount();
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0));
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        expect(executions).toBe(4);
      }),
    ),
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
});

describe("runtime command runner", () => {
  const start = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.forkChild(Effect.exit(effect), { startImmediately: true });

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
});
