import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderSession,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderSessionAccessChanges from "@t3tools/provider-core/server/ProviderSessionAccessChanges";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import {
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

it.effect(
  "retains queued replies through a storage outage and clears the pending hold after recovery",
  () =>
    Effect.gen(function* () {
      let offline = true;
      const threadId = ThreadId.make("import");
      const bindingId = ProviderThreadId.make("binding");
      const now = yield* DateTime.now;
      const thread = makeThread(threadId, now, { activeProviderThreadId: bindingId });
      const instanceId = thread.providerInstanceId;
      const binding = makeProviderThread(threadId, bindingId, now);
      const run = makeRun(threadId, RunId.make("queued"), now, {
        status: "queued",
        queuePosition: 1,
      });
      const resumed = makeRun(threadId, RunId.make("resumed"), now, {
        ordinal: 2,
        status: "queued",
        queuePosition: 2,
      });
      const drained = yield* Deferred.make<void>();
      let failedReads = 0;
      const store = Layer.effect(
        ProjectionStore.ProjectionStoreV2,
        Effect.map(ProjectionStore.ProjectionStoreV2, (base) => ({
          ...base,
          findNativeSessionBindings: (instance, id) => {
            if (id === "next") return Deferred.succeed(drained, undefined).pipe(Effect.as([]));
            if (offline) {
              failedReads++;
              return Effect.fail(
                new ProjectionStore.ProjectionStoreReadError({
                  threadId,
                }),
              );
            }
            return base.findNativeSessionBindings(instance, id);
          },
        })),
      ).pipe(Layer.provide(ProjectionStore.layer));
      const layers = ProviderAuthService.layerSessionAccessChanges.pipe(
        Layer.provide(
          Layer.mergeAll(
            EventSink.layer,
            ThreadCommandExecutor.layer,
            IdAllocator.layer,
            ProviderInstanceRegistry.layerEmpty,
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(store, EventStore.layer)),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(NodeCrypto.layer),
        Layer.provideMerge(ProviderSessionAccessChanges.layer),
      );
      const context = yield* Layer.build(layers);
      const changes = Context.get(
        context,
        ProviderSessionAccessChanges.ProviderSessionAccessChanges,
      );
      const projections = Context.get(context, ProjectionStore.ProjectionStoreV2);
      yield* projections.apply(threadCreatedEvent("thread", thread));
      yield* projections.apply(
        providerThreadUpdatedEvent("binding", {
          ...binding,
          nativeThreadRef: { driver: binding.driver, nativeId: "original", strength: "strong" },
        }),
      );
      yield* projections.apply(runEvent("queued", "run.created", run));
      yield* projections.apply(runEvent("resumed", "run.created", resumed));
      const read = { instanceId, nativeId: "original", isSessionAccessDenied: () => offline };
      yield* changes.publish(read, Effect.succeed([run.id, resumed.id]));
      yield* changes.publish(read, Effect.succeed(null));
      yield* changes.publish({ ...read, nativeId: "next" });
      yield* Deferred.await(drained);
      yield* TestClock.adjust("999 millis");
      assert.strictEqual(failedReads, 1);
      yield* TestClock.adjust("1 millis");
      assert.strictEqual(failedReads, 2);
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(yield* changes.pendingHold(instanceId, read.nativeId, run));
      offline = false;
      const acknowledge = yield* changes.prepareResume(instanceId, read.nativeId, [resumed.id]);
      assert.isTrue(yield* changes.pendingHold(instanceId, read.nativeId, resumed));
      yield* acknowledge;
      assert.isFalse(yield* changes.pendingHold(instanceId, read.nativeId, resumed));
      const later = makeRun(threadId, RunId.make("later"), yield* DateTime.now, {
        ordinal: 3,
        status: "queued",
        queuePosition: 3,
      });
      yield* projections.apply(runEvent("later", "run.created", later));
      assert.isFalse(yield* changes.pendingHold(instanceId, read.nativeId, later));
      yield* TestClock.adjust("6 seconds");
      assert.isFalse(yield* changes.pendingHold(instanceId, read.nativeId, run));
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      assert.deepEqual(
        runs
          .filter((item) => item.queueHoldReason === "session_access_denied")
          .map((item) => item.id),
        [run.id],
      );
    }).pipe(Effect.scoped),
);

const instanceId = ProviderInstanceId.make("antigravity-personal");
const otherInstanceId = ProviderInstanceId.make("antigravity-work");
const unsupportedInstanceId = ProviderInstanceId.make("codex");
const driverKind = ProviderDriverKind.make("antigravity");
const owner = "paired-client-owner";
const otherOwner = "paired-client-other";
const flowId = "test-sign-in-flow";
const callbackUrl = "http://127.0.0.1:48123/?state=test-state&code=test-code";
const now = "2026-09-02T00:00:00.000Z";
const idleAuthState: ProviderAuthState = {
  instanceId,
  phase: "idle",
  flowId: null,
  authorizationUrl: null,
  expiresAt: null,
  message: null,
};
const waitingAuthState: ProviderAuthState = {
  ...idleAuthState,
  phase: "waiting",
  flowId,
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-state",
  expiresAt: "2026-09-02T00:05:00.000Z",
};

function makeProvider(status: ServerProvider["auth"]["status"]): ServerProvider {
  return {
    instanceId,
    driver: driverKind,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status },
    checkedAt: now,
    models: [],
    slashCommands: [],
    skills: [],
  };
}

function makeInstance({
  provider,
  ...input
}: {
  instanceId: ProviderInstanceId;
  enabled: boolean;
  auth?: ProviderAuthService.ProviderAuthController;
  provider?: SubscriptionRef.SubscriptionRef<ServerProvider>;
}): ProviderInstance {
  const notRefreshed = () => Effect.die("Auth routing must not refresh the provider snapshot.");
  return {
    ...input,
    driverKind,
    displayName: undefined,
    continuationIdentity: { driverKind, continuationKey: input.instanceId },
    snapshot: {
      resolveMaintenance: notRefreshed,
      getSnapshot: provider
        ? SubscriptionRef.get(provider)
        : Effect.succeed(makeProvider("unauthenticated")),
      refresh: notRefreshed(),
      streamChanges: provider ? SubscriptionRef.changes(provider) : Stream.empty,
      applyUsageLimits: notRefreshed,
    },
    get orchestrationAdapter(): never {
      throw new Error("Auth routing must not start an adapter session.");
    },
    get textGeneration(): never {
      throw new Error("Auth routing must not generate text.");
    },
  };
}

const nowUtc = DateTime.makeUnsafe(now);

const makeProjectionStoreLayer = () =>
  ProjectionStore.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerDigest),
  );

function makeAuthThread(
  thread: string,
  input: { readonly providerInstanceId?: ProviderInstanceId; readonly active?: boolean } = {},
) {
  const providerInstanceId = input.providerInstanceId ?? instanceId;
  return makeThread(ThreadId.make(thread), nowUtc, {
    projectId: ProjectId.make("project-provider-auth-test"),
    title: thread,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gemini-2.5-pro" },
    runtimeMode: "approval-required",
    activeProviderThreadId:
      input.active === false ? null : ProviderThreadId.make(`${thread}:native`),
  });
}

function makeSession(
  session: string,
  status: OrchestrationV2ProviderSession["status"] = "ready",
  providerInstanceId = instanceId,
) {
  return makeProviderSession(ProviderSessionId.make(session), nowUtc, {
    driver: driverKind,
    providerInstanceId,
    status,
    cwd: "/workspace",
    model: null,
    capabilities: AcpProviderCapabilities,
  });
}

function sessionThreads(list: ReadonlyArray<OrchestrationV2ProviderSession>) {
  return {
    threads: list.map((session) => makeAuthThread(session.id)),
    sessions: new Map(list.map((session) => [ThreadId.make(session.id), [session]])),
  };
}

const makeHarness = Effect.fn("ProviderAuthService.test.makeHarness")(function* (
  input: {
    threads?: ReadonlyArray<OrchestrationV2AppThread>;
    sessions?: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2ProviderSession>>;
    stopError?: boolean;
    sharedCredentials?: boolean;
    sharedBusy?: boolean;
  } = {},
) {
  const actions: string[] = [];
  const registryChanges = yield* PubSub.unbounded<void>();
  const threads = input.threads ?? [];
  const sessions = new Map(
    [...(input.sessions?.entries() ?? [])].map(([threadId, list]) => [threadId, [...list]]),
  );
  const released: string[] = [];
  const idle = idleAuthState;
  let state = idle;
  let flowOwner: string | undefined;
  let gateClosed = false;

  const checkOwner = Effect.fn("ProviderAuthService.test.checkOwner")(function* (
    ownerSessionId: string,
    requestedFlowId: string,
    operation: string,
  ) {
    if (ownerSessionId !== flowOwner || requestedFlowId !== state.flowId) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "This sign-in belongs to another client or has expired.",
      });
    }
  });

  const auth: ProviderAuthService.ProviderAuthController = {
    ...(input.sharedCredentials
      ? { credentialBinding: { owner: "provider" as const, key: "shared" } }
      : {}),
    start: Effect.fn(function* (ownerSessionId, stopSessions) {
      gateClosed = true;
      actions.push("close-gate");
      yield* stopSessions ?? Effect.void;
      flowOwner = ownerSessionId;
      state = waitingAuthState;
      actions.push("start-sign-in");
      return state;
    }),
    complete: Effect.fn(function* (ownerSessionId, request) {
      yield* checkOwner(ownerSessionId, request.flowId, "complete");
      if (request.callbackUrl !== callbackUrl) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "complete",
          detail: "The redirect URL does not match this sign-in.",
        });
      }
      state = { ...idle, flowId, phase: "succeeded" };
      return state;
    }),
    cancel: Effect.fn(function* (ownerSessionId, requestedFlowId) {
      yield* checkOwner(ownerSessionId, requestedFlowId, "cancel");
      state = { ...idle, flowId, phase: "cancelled" };
      return state;
    }),
    logout: Effect.fn(function* (stopSessions) {
      gateClosed = true;
      actions.push("close-gate");
      yield* stopSessions;
      actions.push("native-logout");
      state = idle;
      flowOwner = undefined;
      return state;
    }),
    subscribe: (ownerSessionId) =>
      Stream.fromEffect(Effect.sync(() => (ownerSessionId === flowOwner ? state : idle))),
    isLogoutPrompt: (text, hasAttachments) => !hasAttachments && text.trim() === "/logout",
  };
  const instances = [
    makeInstance({ instanceId, enabled: true, auth }),
    makeInstance({ instanceId: unsupportedInstanceId, enabled: true }),
    ...(input.sharedCredentials
      ? [
          makeInstance({
            instanceId: otherInstanceId,
            enabled: true,
            auth: {
              ...auth,
              isChangingCredentials: Effect.succeed(input.sharedBusy ?? false),
              invalidate: Effect.sync(() => {
                actions.push("invalidate-shared");
              }),
            },
          }),
        ]
      : []),
  ];
  const projectionsLayer = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const real = yield* ProjectionStore.ProjectionStoreV2;
      let eventOrdinal = 0;
      for (const [index, thread] of threads.entries()) {
        const occurredAt = DateTime.add(nowUtc, { seconds: index });
        yield* real
          .apply({
            id: EventId.make(`auth-test:thread:${++eventOrdinal}`),
            type: "thread.created",
            threadId: thread.id,
            occurredAt,
            payload: { ...thread, createdAt: occurredAt, updatedAt: occurredAt },
          })
          .pipe(Effect.orDie);
        for (const session of sessions.get(thread.id) ?? []) {
          yield* real
            .apply({
              id: EventId.make(`auth-test:session:${++eventOrdinal}`),
              type: "provider-session.attached",
              threadId: thread.id,
              occurredAt,
              payload: session,
            })
            .pipe(Effect.orDie);
        }
      }
      return ProjectionStore.ProjectionStoreV2.of({
        ...real,
        getRecoveryThreadIds: (kind, projects) =>
          Effect.gen(function* () {
            assert.isTrue(gateClosed);
            actions.push("list-threads");
            return yield* real.getRecoveryThreadIds(kind, projects);
          }),
        getThreadRecords: (threadId, fields, filter) =>
          Effect.sync(() => {
            actions.push(`sessions:${threadId}`);
          }).pipe(Effect.andThen(real.getThreadRecords(threadId, fields, filter))),
      });
    }),
  ).pipe(Layer.provide(makeProjectionStoreLayer()));

  const context = yield* Layer.build(
    Layer.effect(
      ProviderAuthService.ProviderAuthService,
      ProviderAuthService.makeWithRelease(
        () => Effect.die("Unexpected session read."),
        ({ providerSessionId, reason }) =>
          Effect.gen(function* () {
            assert.isTrue(gateClosed);
            actions.push(`stop:${providerSessionId}`);
            if (input.stopError) {
              return yield* new ProviderSessionManager.ProviderSessionReleaseError({
                providerSessionId,
                reason,
                cause: new Error("private process diagnostics"),
              });
            }
            released.push(providerSessionId);
            for (const [threadId, list] of sessions) {
              const remaining = list.filter((session) => session.id !== providerSessionId);
              if (remaining.length === 0) sessions.delete(threadId);
              else sessions.set(threadId, remaining);
            }
          }),
      ),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              getInstance: (id) =>
                Effect.sync(() => instances.find((instance) => instance.instanceId === id)),
              listInstances: Effect.succeed(instances),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.fromPubSub(registryChanges),
              subscribeChanges: PubSub.subscribe(registryChanges),
            }),
          ),
          projectionsLayer,
        ),
      ),
    ),
  );
  const service = yield* Effect.service(ProviderAuthService.ProviderAuthService).pipe(
    Effect.provide(context),
  );
  return {
    service,
    actions,
    released,
    sessions,
  };
});

const makeStreamingController = Effect.fn("ProviderAuthService.test.makeStreamingController")(
  function* (flowOwner: string) {
    const state = yield* SubscriptionRef.make(idleAuthState);
    const closedSubscriptions = yield* Queue.unbounded<string>();
    const unused = () => Effect.die("Unexpected auth operation in a subscription test.");
    const auth: ProviderAuthService.ProviderAuthController = {
      start: unused,
      complete: unused,
      cancel: unused,
      logout: unused,
      subscribe: (ownerSessionId) =>
        SubscriptionRef.changes(state).pipe(
          Stream.map((current) => (ownerSessionId === flowOwner ? current : idleAuthState)),
          Stream.ensuring(Queue.offer(closedSubscriptions, ownerSessionId)),
        ),
    };
    return {
      auth,
      state,
      closedSubscriptions,
    };
  },
);

const makeSubscriptionHarness = Effect.fn("ProviderAuthService.test.makeSubscriptionHarness")(
  function* (initial: ProviderInstance) {
    const changes = yield* PubSub.unbounded<void>();
    let current: ProviderInstance | undefined = initial;
    const context = yield* Layer.build(
      Layer.effect(
        ProviderAuthService.ProviderAuthService,
        ProviderAuthService.makeWithRelease(
          () => Effect.die("Unexpected session read."),
          () => Effect.die("Unexpected session release."),
        ),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              ProviderInstanceRegistry.ProviderInstanceRegistry,
              ProviderInstanceRegistry.ProviderInstanceRegistry.of({
                subscribeChanges: PubSub.subscribe(changes),
                streamChanges: Stream.fromPubSub(changes),
                listInstances: Effect.sync(() => (current ? [current] : [])),
                listUnavailable: Effect.succeed([]),
                getInstance: () => Effect.sync(() => current),
              }),
            ),
            makeProjectionStoreLayer(),
          ),
        ),
      ),
    );
    const service = yield* Effect.service(ProviderAuthService.ProviderAuthService).pipe(
      Effect.provide(context),
    );
    return {
      service,
      replace: Effect.fn(function* (replacement: ProviderInstance | undefined) {
        current = replacement;
        yield* PubSub.publish(changes, undefined);
      }),
    };
  },
);

const observeAuth = Effect.fn("ProviderAuthService.test.observeAuth")(function* (
  stream: Stream.Stream<ProviderAuthState, ProviderSetupError>,
) {
  const states = yield* Queue.unbounded<ProviderAuthState>();
  const fiber = yield* stream.pipe(
    Stream.runForEach((state) => Queue.offer(states, state)),
    Effect.forkScoped,
  );
  return { states, fiber };
});

describe("ProviderAuthService", () => {
  it.effect(
    "stops sessions sharing credentials and invalidates their processes before logout",
    () =>
      Effect.gen(function* () {
        const { service, actions, sessions } = yield* makeHarness({
          sharedCredentials: true,
          ...sessionThreads([
            makeSession("target"),
            makeSession("shared", "ready", otherInstanceId),
            makeSession("unrelated", "ready", unsupportedInstanceId),
          ]),
        });
        yield* service.logout({ instanceId });
        assert.deepStrictEqual([...sessions.keys()], [ThreadId.make("unrelated")]);
        assert.isBelow(actions.indexOf("stop:shared"), actions.indexOf("invalidate-shared"));
        assert.isBelow(actions.indexOf("invalidate-shared"), actions.indexOf("native-logout"));
      }),
  );
  it.effect("rejects overlapping changes to a shared sign-in", () =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness({
        sharedCredentials: true,
        sharedBusy: true,
      });
      for (const task of [service.start({ instanceId }, owner), service.logout({ instanceId })]) {
        const error = yield* task.pipe(Effect.flip);
        assert.include(error.detail, "shared sign-in");
      }
      assert.deepStrictEqual(actions, []);
    }),
  );

  it.effect("keeps sign-in state private and accepts the owner's redirect URL", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness();
      const waiting = yield* service.start({ instanceId }, owner);
      const ownerStates = yield* service
        .subscribe({ instanceId }, owner)
        .pipe(Stream.take(1), Stream.runCollect);
      const otherStates = yield* service
        .subscribe({ instanceId }, otherOwner)
        .pipe(Stream.take(1), Stream.runCollect);

      assert.deepStrictEqual(ownerStates, [waiting]);
      assert.strictEqual(otherStates[0]?.authorizationUrl, null);
      assert.strictEqual(otherStates[0]?.flowId, null);

      const otherError = yield* Effect.flip(
        service.complete({ instanceId, flowId, callbackUrl }, otherOwner),
      );
      assert.strictEqual(otherError.operation, "complete");
      const complete = yield* service.complete({ instanceId, flowId, callbackUrl }, owner);
      assert.strictEqual(complete.phase, "succeeded");
      assert.strictEqual(complete.authorizationUrl, null);
    }),
  );

  it.effect("keeps private auth subscriptions current after an instance config change", () =>
    Effect.gen(function* () {
      const first = yield* makeStreamingController(owner);
      const replacement = yield* makeStreamingController(otherOwner);
      yield* SubscriptionRef.set(first.state, waitingAuthState);
      const { service, replace } = yield* makeSubscriptionHarness(
        makeInstance({ instanceId, enabled: true, auth: first.auth }),
      );
      const firstClient = yield* observeAuth(service.subscribe({ instanceId }, owner));
      const secondClient = yield* observeAuth(service.subscribe({ instanceId }, otherOwner));
      assert.deepStrictEqual(yield* Queue.take(firstClient.states), waitingAuthState);
      assert.deepStrictEqual(yield* Queue.take(secondClient.states), idleAuthState);

      yield* replace(makeInstance({ instanceId, enabled: true, auth: replacement.auth }));
      assert.deepStrictEqual(yield* Queue.take(firstClient.states), idleAuthState);
      assert.deepStrictEqual(yield* Queue.take(secondClient.states), idleAuthState);
      const closed = yield* Queue.takeN(first.closedSubscriptions, 2);
      assert.deepStrictEqual(new Set(closed), new Set([owner, otherOwner]));

      const staleState: ProviderAuthState = { ...idleAuthState, phase: "cancelled" };
      yield* SubscriptionRef.set(first.state, staleState);
      const newWaiting: ProviderAuthState = {
        ...waitingAuthState,
        flowId: "replacement-flow",
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=replacement-state",
      };
      yield* SubscriptionRef.set(replacement.state, newWaiting);
      assert.deepStrictEqual(yield* Queue.take(firstClient.states), idleAuthState);
      assert.deepStrictEqual(yield* Queue.take(secondClient.states), newWaiting);
    }),
  );

  it.effect("drops a failed sign-in once the signed-out provider is verified as signed in", () =>
    Effect.gen(function* () {
      const provider = yield* SubscriptionRef.make(makeProvider("unauthenticated"));
      const controller = yield* makeStreamingController(owner);
      const attempt = (id: string) => ({ ...waitingAuthState, flowId: id });
      let nextAttempt = attempt("signed-out-attempt");
      const auth: ProviderAuthService.ProviderAuthController = {
        ...controller.auth,
        start: () => SubscriptionRef.setAndGet(controller.state, nextAttempt),
      };
      const { service } = yield* makeSubscriptionHarness(
        makeInstance({ instanceId, enabled: true, auth, provider }),
      );
      const fail = SubscriptionRef.updateAndGet(controller.state, (state) => ({
        ...state,
        phase: "failed" as const,
        message: "Sign-in expired. Start again.",
      }));
      const latest = service
        .subscribe({ instanceId }, owner)
        .pipe(Stream.take(1), Stream.runCollect);

      yield* service.start({ instanceId }, owner);
      const expired = yield* fail;
      const client = yield* observeAuth(service.subscribe({ instanceId }, owner));
      assert.deepStrictEqual(yield* Queue.take(client.states), expired);

      yield* SubscriptionRef.set(provider, makeProvider("authenticated"));
      const cleared = yield* Queue.take(client.states);
      assert.strictEqual(cleared.phase, "idle");
      assert.strictEqual(cleared.message, null);
      assert.deepStrictEqual(yield* latest, [cleared]);

      // The account is still signed in, so only this message says that changing it failed.
      nextAttempt = attempt("change-account-attempt");
      yield* service.start({ instanceId }, owner);
      const changeFailed = yield* fail;
      assert.deepStrictEqual(yield* latest, [changeFailed]);

      // Before the first check, the attempt may be an account change too.
      yield* SubscriptionRef.set(provider, makeProvider("unknown"));
      nextAttempt = attempt("unchecked-attempt");
      yield* service.start({ instanceId }, owner);
      const uncheckedFailed = yield* fail;
      yield* SubscriptionRef.set(provider, makeProvider("authenticated"));
      assert.deepStrictEqual(yield* latest, [uncheckedFailed]);
    }),
  );

  it.effect("stops every live session on the instance before native logout", () =>
    Effect.gen(function* () {
      const { service, actions, released } = yield* makeHarness({
        threads: [
          makeAuthThread("running"),
          makeAuthThread("starting"),
          makeAuthThread("idle", { active: false }),
          makeAuthThread("other-instance", { providerInstanceId: otherInstanceId }),
        ],
        sessions: new Map([
          [
            ThreadId.make("running"),
            [
              makeSession("running-session", "running"),
              makeSession("stopped-session", "stopped"),
              makeSession("errored-session", "error"),
              makeSession("foreign-session", "ready", otherInstanceId),
            ],
          ],
          [ThreadId.make("starting"), [makeSession("starting-session", "starting")]],
          [ThreadId.make("idle"), [makeSession("idle-session")]],
          [
            ThreadId.make("other-instance"),
            [makeSession("other-session", "ready", otherInstanceId)],
          ],
        ]),
      });
      const state = yield* service.logout({ instanceId });

      assert.strictEqual(state.phase, "idle");
      assert.deepStrictEqual(actions, [
        "close-gate",
        "list-threads",
        "sessions:running",
        "stop:running-session",
        "sessions:starting",
        "stop:starting-session",
        "sessions:idle",
        "stop:idle-session",
        "sessions:other-instance",
        "native-logout",
      ]);
      assert.deepStrictEqual(released, ["running-session", "starting-session", "idle-session"]);
    }),
  );

  it.effect(
    "releases a shared native session once after a thread's selected provider changes",
    () =>
      Effect.gen(function* () {
        const shared = makeSession("shared-native-session");
        const { service, released } = yield* makeHarness({
          threads: [
            makeAuthThread("changed-selection", { providerInstanceId: otherInstanceId }),
            makeAuthThread("same-session"),
          ],
          sessions: new Map([
            [ThreadId.make("changed-selection"), [shared]],
            [ThreadId.make("same-session"), [shared]],
          ]),
        });

        yield* service.logout({ instanceId });

        assert.deepStrictEqual(released, [shared.id]);
      }),
  );

  it.effect("refuses a chat sign-out that no person sent", () =>
    Effect.gen(function* () {
      const { service, actions } = yield* makeHarness({});
      const error = yield* Effect.flip(
        service.tryHandlePromptCommand({
          instanceId,
          text: "/logout",
          hasAttachments: false,
          sentByPerson: false,
        }),
      );

      assert.strictEqual(error.operation, "logout");
      assert.deepStrictEqual(actions, []);
      // Any other prompt still goes to the provider.
      assert.isFalse(
        yield* service.tryHandlePromptCommand({
          instanceId,
          text: "hello",
          hasAttachments: false,
          sentByPerson: false,
        }),
      );
    }),
  );

  it.effect("does not log out or consume the command when stopping a session fails", () =>
    Effect.gen(function* () {
      const { service, actions, released } = yield* makeHarness({
        threads: [makeAuthThread("active")],
        sessions: new Map([[ThreadId.make("active"), [makeSession("active-session")]]]),
        stopError: true,
      });
      const error = yield* Effect.flip(
        service.tryHandlePromptCommand({
          instanceId,
          text: "/logout",
          hasAttachments: false,
          sentByPerson: true,
        }),
      );

      assert.instanceOf(error, ProviderSetupError);
      assert.strictEqual(error.operation, "stopSessions");
      assert.notInclude(error.detail, "private process diagnostics");
      assert.deepStrictEqual(released, []);
      assert.deepStrictEqual(actions, [
        "close-gate",
        "list-threads",
        "sessions:active",
        "stop:active-session",
      ]);
    }),
  );
});
