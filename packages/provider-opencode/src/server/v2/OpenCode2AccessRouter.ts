import type {
  ModelSelection,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

type Runtime = ProviderAdapter.ProviderAdapterV2SessionRuntime;
type OpenInput = ProviderAdapter.ProviderAdapterV2OpenSessionInput;
type Policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy;
type AdapterError = ProviderAdapter.ProviderAdapterV2Error;

export type Access = "restricted" | "fullAccess";

// Such a session also runs on a process that loads the checkout's own config.
export const runsEveryToolUnasked = (policy: Pick<Policy, "runtimeMode">) =>
  policy.runtimeMode === "full-access";

const accessOf = (policy: Pick<Policy, "runtimeMode">): Access =>
  runsEveryToolUnasked(policy) ? "fullAccess" : "restricted";

export type AccessRuntime = Runtime &
  Required<
    Pick<
      Runtime,
      | "compactThread"
      | "resumeTurn"
      | "hasPendingBackgroundWork"
      | "hasPendingBackgroundWorkForThread"
      | "getModelContextWindow"
      | "awaitBackgroundTasks"
      | "stopTask"
    >
  >;

/** One OpenCode server's view of the instance session. */
export interface AccessSession {
  readonly runtime: AccessRuntime;
  /** Unloads an idle thread; false while it still runs work on this server. */
  readonly release: (providerThread: OrchestrationV2ProviderThread) => Effect.Effect<boolean>;
  readonly ensureQuiet: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void, AdapterError>;
}

const statusRank: Record<OrchestrationV2ProviderSession["status"], number> = {
  stopped: 0,
  ready: 1,
  starting: 2,
  running: 3,
  waiting: 4,
  error: 5,
};

/**
 * Serves one shared instance session from two OpenCode servers, so each thread runs on the
 * server its own access mode allows: only Full access threads reach the process that loads
 * the checkout's config. Threads move between them on a mode change; both share one data dir.
 */
export const make = Effect.fn("OpenCode2AccessRouter.make")(function* (options: {
  readonly input: OpenInput;
  readonly open: (
    access: Access,
    input: OpenInput,
  ) => Effect.Effect<AccessSession, AdapterError, Scope.Scope>;
}) {
  const sessionScope = yield* Effect.scope;
  const initialAccess = accessOf(options.input.runtimePolicy);
  const sessions = new Map<Access, AccessSession>();
  const latest = new Map<Access, OrchestrationV2ProviderSession>();
  const owners = new Map<string, Access>();
  const requestOwners = new Map<RuntimeRequestId, Access>();
  const events = yield* Queue.unbounded<
    ProviderAdapter.ProviderAdapterV2Event,
    AdapterError | Cause.Done
  >();
  const opening = yield* Semaphore.make(1);
  const threadLocks = yield* KeyedLock.make<string>();

  const initial = yield* options.open(initialAccess, options.input);
  const driver = initial.runtime.driver;
  let session = initial.runtime.providerSession;

  // The busiest server speaks for the session: an error or a pending approval on either shows.
  const mergedSession = (updatedAt: OrchestrationV2ProviderSession["updatedAt"]) => {
    let winner = session;
    let rank = -1;
    for (const candidate of latest.values()) {
      if (statusRank[candidate.status] <= rank) continue;
      winner = candidate;
      rank = statusRank[candidate.status];
    }
    return { ...session, status: winner.status, lastError: winner.lastError, updatedAt };
  };

  const forward = (access: Access) =>
    Effect.fnUntraced(function* (event: ProviderAdapter.ProviderAdapterV2Event) {
      switch (event.type) {
        case "provider_session.updated": {
          latest.set(access, event.providerSession);
          const next = mergedSession(event.providerSession.updatedAt);
          if (next.status === session.status && next.lastError === session.lastError) return;
          session = next;
          yield* Queue.offer(events, { ...event, providerSession: next });
          return;
        }
        case "provider_thread.updated":
          // Subagent threads are created by the server, so their owner is learned here.
          if (!owners.has(event.providerThread.id)) owners.set(event.providerThread.id, access);
          break;
        case "runtime_request.updated":
          if (event.runtimeRequest.status === "pending") {
            requestOwners.set(event.runtimeRequest.id, access);
          } else {
            requestOwners.delete(event.runtimeRequest.id);
          }
          break;
      }
      yield* Queue.offer(events, event);
    });

  // Either server's stream ending ends the session, which releases every thread on it.
  const attach = (access: Access, opened: AccessSession) =>
    Effect.suspend(() => {
      sessions.set(access, opened);
      latest.set(access, opened.runtime.providerSession);
      return Stream.runForEach(opened.runtime.events, forward(access)).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) ? Queue.end(events) : Queue.failCause(events, exit.cause),
        ),
        Effect.forkIn(sessionScope),
        Effect.asVoid,
      );
    });
  yield* attach(initialAccess, initial);

  const openInput = (call: {
    readonly threadId?: ThreadId | null | undefined;
    readonly modelSelection?: ModelSelection | undefined;
    readonly runtimePolicy?: Policy | undefined;
  }): OpenInput => ({
    ...options.input,
    ...(call.threadId == null ? {} : { threadId: call.threadId }),
    ...(call.modelSelection === undefined ? {} : { modelSelection: call.modelSelection }),
    // A thread without a known mode gets the strictest rules until its next turn writes its own.
    runtimePolicy: call.runtimePolicy ?? {
      ...options.input.runtimePolicy,
      runtimeMode: "approval-required",
    },
  });

  // The server opens with the thread that first needs it, so its default cwd and rules are that thread's.
  const sessionFor = (
    access: Access,
    trigger: () => OpenInput,
  ): Effect.Effect<AccessSession, AdapterError> => {
    const existing = sessions.get(access);
    if (existing !== undefined) return Effect.succeed(existing);
    return opening.withPermit(
      Effect.suspend(() => {
        const raced = sessions.get(access);
        if (raced !== undefined) return Effect.succeed(raced);
        return Effect.gen(function* () {
          const scope = yield* Scope.fork(sessionScope);
          const opened = yield* options.open(access, trigger()).pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
          );
          yield* attach(access, opened);
          return opened;
        });
      }),
    );
  };

  // A thread T3 never loaded here is read where it cannot load the checkout's config.
  const sessionOf = (providerThread: OrchestrationV2ProviderThread) =>
    sessionFor(owners.get(providerThread.id) ?? "restricted", () =>
      openInput({ threadId: providerThread.appThreadId }),
    );

  const serialized = <A>(
    providerThread: OrchestrationV2ProviderThread | undefined,
    effect: Effect.Effect<A, AdapterError>,
  ) => (providerThread === undefined ? effect : threadLocks.withLock(providerThread.id, effect));

  const loadOn = Effect.fnUntraced(function* (
    access: Access,
    providerThread: OrchestrationV2ProviderThread | undefined,
    call: Parameters<typeof openInput>[0],
    load: (runtime: AccessRuntime) => Effect.Effect<OrchestrationV2ProviderThread, AdapterError>,
  ) {
    const from = providerThread === undefined ? undefined : owners.get(providerThread.id);
    if (providerThread !== undefined && from !== undefined && from !== access) {
      const released = yield* sessions.get(from)!.release(providerThread);
      if (!released) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail:
            "This thread can't switch into or out of Full access while it still has work running.",
        });
      }
      owners.delete(providerThread.id);
    }
    const target = yield* sessionFor(access, () => openInput(call));
    const loaded = yield* load(target.runtime);
    owners.set(loaded.id, access);
    return loaded;
  });

  const onTurnServer = (
    turnInput: Pick<
      ProviderAdapter.ProviderAdapterV2TurnInput,
      "providerThread" | "threadId" | "modelSelection" | "runtimePolicy"
    >,
    run: (runtime: AccessRuntime) => Effect.Effect<void, AdapterError>,
  ) =>
    serialized(
      turnInput.providerThread,
      Effect.gen(function* () {
        const access = accessOf(turnInput.runtimePolicy);
        const providerThread = turnInput.providerThread;
        if (owners.get(providerThread.id) !== access) {
          const resume = {
            providerThread,
            threadId: turnInput.threadId,
            modelSelection: turnInput.modelSelection,
            runtimePolicy: turnInput.runtimePolicy,
          };
          yield* loadOn(access, providerThread, resume, (runtime) => runtime.resumeThread(resume));
        }
        yield* run(sessions.get(access)!.runtime);
      }),
    );

  const runtime: Runtime = {
    instanceId: initial.runtime.instanceId,
    driver,
    providerSessionId: options.input.providerSessionId,
    get providerSession() {
      return session;
    },
    events: Stream.fromQueue(events),
    hasPendingBackgroundWork: Effect.suspend(() =>
      Effect.forEach([...sessions.values()], (opened) => opened.runtime.hasPendingBackgroundWork),
    ).pipe(Effect.map((pending) => pending.some(Boolean))),
    hasPendingBackgroundWorkForThread: (providerThread, pendingOptions) => {
      const access = owners.get(providerThread.id);
      const opened = access === undefined ? undefined : sessions.get(access);
      return opened === undefined
        ? Effect.succeed(false)
        : opened.runtime.hasPendingBackgroundWorkForThread(providerThread, pendingOptions);
    },
    // Full access reads the checkout's config, which can define a model's limits.
    getModelContextWindow: (selection, cwd) =>
      sessions.get("fullAccess")?.runtime.getModelContextWindow(selection, cwd) ??
      sessions.get("restricted")?.runtime.getModelContextWindow(selection, cwd),
    ensureThread: (threadInput) => {
      const existing = threadInput.existingProviderThread;
      return serialized(
        existing?.nativeThreadRef == null ? undefined : existing,
        loadOn(accessOf(threadInput.runtimePolicy), existing, threadInput, (target) =>
          target.ensureThread(threadInput),
        ),
      );
    },
    resumeThread: (threadInput) => {
      const providerThread = threadInput.providerThread;
      const access =
        threadInput.runtimePolicy === undefined
          ? (owners.get(providerThread.id) ?? "restricted")
          : accessOf(threadInput.runtimePolicy);
      return serialized(
        providerThread,
        loadOn(
          access,
          providerThread,
          {
            threadId: threadInput.threadId ?? providerThread.appThreadId,
            modelSelection: threadInput.modelSelection,
            runtimePolicy: threadInput.runtimePolicy,
          },
          (target) => target.resumeThread(threadInput),
        ),
      );
    },
    startTurn: (turnInput) => onTurnServer(turnInput, (target) => target.startTurn(turnInput)),
    resumeTurn: (turnInput) => onTurnServer(turnInput, (target) => target.resumeTurn(turnInput)),
    compactThread: (turnInput) =>
      onTurnServer(turnInput, (target) => target.compactThread(turnInput)),
    steerTurn: (steerInput) =>
      sessionOf(steerInput.providerThread).pipe(
        Effect.flatMap((opened) => opened.runtime.steerTurn(steerInput)),
      ),
    interruptTurn: (interruptInput) =>
      sessionOf(interruptInput.providerThread).pipe(
        Effect.flatMap((opened) => opened.runtime.interruptTurn(interruptInput)),
      ),
    awaitBackgroundTasks: (awaitInput) =>
      sessionOf(awaitInput.providerThread).pipe(
        Effect.flatMap((opened) => opened.runtime.awaitBackgroundTasks(awaitInput)),
      ),
    stopTask: (stopInput) =>
      sessionOf(stopInput.providerThread).pipe(
        Effect.flatMap((opened) => opened.runtime.stopTask(stopInput)),
      ),
    unloadThread: ({ providerThread }) =>
      serialized(
        providerThread,
        Effect.gen(function* () {
          const access = owners.get(providerThread.id);
          const opened = access === undefined ? undefined : sessions.get(access);
          if (opened !== undefined && (yield* opened.release(providerThread))) {
            owners.delete(providerThread.id);
          }
        }),
      ),
    respondToRuntimeRequest: (responseInput) =>
      Effect.suspend(() =>
        sessions
          .get(requestOwners.get(responseInput.requestId) ?? initialAccess)!
          .runtime.respondToRuntimeRequest(responseInput),
      ),
    readThreadSnapshot: (snapshotInput) =>
      sessionOf(snapshotInput.providerThread).pipe(
        Effect.flatMap((opened) => opened.runtime.readThreadSnapshot(snapshotInput)),
      ),
    rollbackThread: (rollbackInput) =>
      serialized(
        rollbackInput.providerThread,
        sessionOf(rollbackInput.providerThread).pipe(
          Effect.flatMap((opened) => opened.runtime.rollbackThread(rollbackInput)),
        ),
      ),
    forkThread: (forkInput) => {
      const source = forkInput.sourceProviderThread;
      return serialized(
        source,
        Effect.gen(function* () {
          const sourceAccess = owners.get(source.id);
          const access =
            forkInput.runtimePolicy === undefined
              ? (sourceAccess ?? "restricted")
              : accessOf(forkInput.runtimePolicy);
          // The fork runs where the new thread will, so only the source's server knows it is busy.
          if (sourceAccess !== undefined && sourceAccess !== access) {
            yield* sessions.get(sourceAccess)!.ensureQuiet(source);
          }
          return yield* loadOn(
            access,
            undefined,
            {
              threadId: forkInput.targetThreadId,
              modelSelection: forkInput.modelSelection,
              runtimePolicy: forkInput.runtimePolicy,
            },
            (target) => target.forkThread(forkInput),
          );
        }),
      );
    },
  };
  return runtime;
});
