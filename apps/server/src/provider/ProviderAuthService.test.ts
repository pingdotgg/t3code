import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type ProviderAuthState,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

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

function makeInstance(input: {
  instanceId: ProviderInstanceId;
  enabled: boolean;
  auth?: ProviderAuthService.ProviderAuthController;
  validateEndpoint?: NonNullable<ProviderInstance["validateEndpoint"]>;
}): ProviderInstance {
  return {
    ...input,
    driverKind,
    displayName: undefined,
    continuationIdentity: { driverKind, continuationKey: input.instanceId },
    get snapshot(): never {
      throw new Error("Auth routing must not refresh the provider snapshot.");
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

function makeTestSessionManager(
  release: ProviderSessionManager.ProviderSessionManagerV2Shape["release"] = () =>
    Effect.die("Unexpected session release."),
): ProviderSessionManager.ProviderSessionManagerV2Shape {
  const unused = () => Effect.die("Unused in ProviderAuthService test.");
  return ProviderSessionManager.ProviderSessionManagerV2.of({
    shutdown: Effect.void,
    open: unused,
    checkCompatible: unused,
    get: unused,
    isLive: () => Effect.succeed(false),
    close: unused,
    closeInstance: unused,
    release,
    releaseIfIdle: () => Effect.succeed(false),
    withInstanceClosed: (_instanceId, effect) => effect,
    detach: unused,
    holdForTurnStart: (_input, effect) => effect,
    releaseUnlessBusy: unused,
    otherWorkingThreads: () => Effect.succeed([]),
    forgetLoadedProviderThread: () => Effect.void,
    subscribePromptSuggestion: () => Stream.empty,
  });
}

function makeThread(
  thread: string,
  input: { readonly providerInstanceId?: ProviderInstanceId; readonly active?: boolean } = {},
): OrchestrationV2AppThread {
  const id = ThreadId.make(thread);
  const threadInstanceId = input.providerInstanceId ?? instanceId;
  return {
    id,
    projectId: ProjectId.make("project-provider-auth-test"),
    title: thread,
    providerInstanceId: threadInstanceId,
    modelSelection: { instanceId: threadInstanceId, model: "gemini-2.5-pro" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId:
      input.active === false ? null : ProviderThreadId.make(`${thread}:native`),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: nowUtc,
    updatedAt: nowUtc,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeSession(
  session: string,
  status: OrchestrationV2ProviderSession["status"] = "ready",
  providerInstanceId = instanceId,
): OrchestrationV2ProviderSession {
  return {
    id: ProviderSessionId.make(session),
    driver: driverKind,
    providerInstanceId,
    status,
    cwd: "/workspace",
    model: null,
    capabilities: AcpProviderCapabilities,
    createdAt: nowUtc,
    updatedAt: nowUtc,
    lastError: null,
  };
}

function sessionThreads(list: ReadonlyArray<OrchestrationV2ProviderSession>) {
  return {
    threads: list.map((session) => makeThread(session.id)),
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
    ProviderAuthService.layer.pipe(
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
          Layer.succeed(
            ProviderSessionManager.ProviderSessionManagerV2,
            makeTestSessionManager(({ providerSessionId, reason }) =>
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
          ),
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
    replaceInstance: (replacement: ProviderInstance) => {
      const index = instances.findIndex(
        (instance) => instance.instanceId === replacement.instanceId,
      );
      assert.isAtLeast(index, 0);
      instances[index] = replacement;
    },
  };
});

it.effect("cancels only the caller's endpoint check and discards results after replacement", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness();
    for (const cancel of [true, false]) {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const instance = makeInstance({
        instanceId,
        enabled: true,
        validateEndpoint: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(finish);
            return { authenticated: true, message: "passed" };
          }).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
      });
      harness.replaceInstance(instance);
      const running = yield* harness.service
        .validateEndpoint({ instanceId, check: "model", model: "CaseSensitive" }, owner)
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(started);
      if (cancel) {
        yield* harness.service.validateEndpoint({ instanceId, check: "cancel" }, otherOwner);
        assert.isFalse(yield* Deferred.isDone(interrupted));
        yield* harness.service.validateEndpoint({ instanceId, check: "cancel" }, owner);
        yield* Deferred.await(interrupted);
      } else {
        harness.replaceInstance(makeInstance({ instanceId, enabled: true }));
        yield* Deferred.succeed(finish, undefined);
      }
      const result = yield* Fiber.join(running);
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure")
        assert.include(result.failure.message, cancel ? "cancelled" : "changed");
    }
  }).pipe(Effect.scoped),
);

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
      ProviderAuthService.layer.pipe(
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
            Layer.succeed(
              ProviderSessionManager.ProviderSessionManagerV2,
              makeTestSessionManager(),
            ),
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

  it.effect("stops every live session on the instance before native logout", () =>
    Effect.gen(function* () {
      const { service, actions, released } = yield* makeHarness({
        threads: [
          makeThread("running"),
          makeThread("starting"),
          makeThread("idle", { active: false }),
          makeThread("other-instance", { providerInstanceId: otherInstanceId }),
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
            makeThread("changed-selection", { providerInstanceId: otherInstanceId }),
            makeThread("same-session"),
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
        threads: [makeThread("active")],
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
