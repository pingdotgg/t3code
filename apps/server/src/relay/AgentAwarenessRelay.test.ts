import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const THREAD_ID = ThreadId.make("relay-thread");
const SECOND_THREAD_ID = ThreadId.make("relay-thread-2");
const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const CHILD_THREAD_ID = ThreadId.make("relay-child-thread");

function waitingChild(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return shell({
    id: CHILD_THREAD_ID,
    title: "Child",
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("child-request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
    ...overrides,
  });
}

const PublishPayload = Schema.Struct({ state: Schema.NullOr(RelayAgentActivityState) });
const decodePublishPayload = Schema.decodeUnknownSync(Schema.fromJsonString(PublishPayload));
const unused = () => Effect.die("Unexpected test dependency call");

describe("startup agent activity", () => {
  it("publishes active work and only terminal runs completed after startup", () => {
    const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
    const oldCompleted = ThreadId.make("old-completed");
    const newCompleted = ThreadId.make("new-completed");
    const oldFailed = ThreadId.make("old-failed");
    const newFailed = ThreadId.make("new-failed");
    const ids = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
      environmentId: EnvironmentId.make("relay-env"),
      startedAt,
      projects: [{ id: PROJECT_ID, title: "Project" }],
      threads: [
        shell(),
        shell({
          id: oldCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({
          id: oldFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({ id: ThreadId.make("idle"), status: "idle" }),
        shell({ id: ThreadId.make("missing-project"), projectId: ProjectId.make("missing") }),
      ],
    });
    assert.deepStrictEqual(ids, [THREAD_ID, newCompleted, newFailed]);
  });
});

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (attempt: number) => Response;
    readonly failSecretRead?: (name: string) => boolean;
    readonly linked?: boolean;
    readonly readShell?: (
      threadId: ThreadId,
    ) => Effect.Effect<ProjectionStore.AgentAwarenessThread | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly catchUpThreads?: ReadonlyArray<ProjectionStore.AgentAwarenessThread>;
    readonly desktopActive?: boolean;
  } = {},
) {
  const values = new Map<string, Uint8Array>(
    options.linked === false
      ? []
      : [
          [PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true")],
          [RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ISSUER_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")],
        ],
  );
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) =>
      Effect.suspend(() => {
        secretReads.push(name);
        if (options.failSecretRead?.(name)) {
          return Effect.fail(
            new ServerSecretStore.SecretStoreReadError({
              resource: name,
              cause: "temporary read failure",
            }),
          );
        }
        return Effect.succeed(Option.fromUndefinedOr(values.get(name)));
      }),
    create: (name, value) => Effect.sync(() => void values.set(name, value)),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    remove: (name) => Effect.sync(() => void values.delete(name)),
    getOrCreateRandom: unused,
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads = ThreadManagementService.ThreadManagementService.of({
    getThreadShell: unused,
    getShellSnapshot: unused,
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return { snapshotSequence: 1, threads: options.catchUpThreads ?? [] };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(
              options.readShell
                ? options.readShell(threadId)
                : Ref.get(currentShell).pipe(
                    Effect.map((thread): ProjectionStore.AgentAwarenessThread | null => thread),
                  ),
            ),
            Effect.map((thread) => ({
              snapshotSequence: 1,
              threads: thread === null ? [] : [thread],
            })),
          ),
    listActiveSubagentThreadIds: unused,
    listAppOwnedChildThreadIds: unused,
    findAppOwnedTaskThreadId: unused,
    countThreads: unused,
    listActiveShellIndex: () => Effect.succeed([]),
    listOlderSettledThreads: unused,
    readShellSnapshot: unused,
    getThreadTitles: unused,
    getThreadLinkMetadata: unused,
    ensureLegacyTranscript: unused,
    dispatch: unused,
    searchThread: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    getThreadHistoryPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("Unused timeline read"),
    getMessageCount: () => Effect.die("unused message count"),
    getRunCount: () => Effect.die("unused run count"),
    getMessagesById: () => Effect.die("unused messages by id"),
    getTurnItem: () => Effect.die("unused turn item read"),
    getThreadRecords: () => Effect.die("unused record read"),
    getWorkspaceMoveBlocker: unused,
    hasUnsettledCheckpointCapture: unused,
    awaitActiveSteerDelivery: unused,
    getThreadProjection: unused,
    getCheckpointContext: unused,
    getThreadSnapshot: unused,
    getThreadTranscript: unused,
    getThreadSnapshotWindow: unused,
    getProjectThreadRecords: () => Effect.die("unused project record read"),
    listProjectThreads: unused,
    sendToThread: unused,
    submitRunOutput: unused,
    assertProviderInstanceEnabled: unused,
    isProviderInstanceEnabledForProject: unused,
    hasReceipt: unused,
    waitForThread: unused,
    settleAfterRun: unused,
    settleThread: unused,
    interruptThread: unused,
    stopWorkflow: () => Effect.die("unused stopWorkflow"),
    forceStopThread: () => Effect.die("unused forceStopThread"),
    awaitBackgroundTasks: unused,
    stopDelegatedTasks: unused,
    getThreadEventSequence: unused,
    recoverDelegatedTask: unused,
    cancelDelegatedTask: unused,
    delegatedTaskResultPending: unused,
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: options.domainEvents ?? Stream.empty,
    streamDomainEventsFrom: () => Stream.empty,
  });
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly state: RelayAgentActivityState | null;
  }> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a serialized activity publish payload"));
      }
      const payload = decodePublishPayload(
        typeof body === "string" ? body : new TextDecoder().decode(body),
      );
      publications.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        state: payload.state,
      });
      try {
        return Promise.resolve(
          options.respond?.(publications.length) ?? Response.json({ ok: true, deliveries: [] }),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
    { preconnect: () => {} },
  );
  const project = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  };
  const nowMs = (yield* DateTime.now).epochMilliseconds;
  const desktopActiveUntilMs = yield* Ref.make<number | null>(
    options.desktopActive ? nowMs + 120_000 : null,
  );
  const desktopUnavailableEvents = yield* Queue.unbounded<void>();
  const relay = yield* AgentAwarenessRelay.make.pipe(
    Effect.provide(EnvironmentKeys.layer),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(
      BackgroundPolicy.BackgroundPolicy,
      BackgroundPolicy.BackgroundPolicy.of({
        reportClientActivity: unused,
        removeRpcClient: unused,
        snapshot: unused(),
        shouldRunScopeWork: unused,
        shouldRunOpportunisticWork: unused(),
        shouldRunHostWork: unused(),
        desktopActivityRemainingMs: () =>
          Effect.gen(function* () {
            const until = yield* Ref.get(desktopActiveUntilMs);
            if (until === null) return 0;
            const currentMs = (yield* DateTime.now).epochMilliseconds;
            return Math.max(0, until - currentMs);
          }),
        streamDesktopActivityUnavailable: Stream.fromQueue(desktopUnavailableEvents),
      }),
    ),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("relay-environment")),
      getDescriptor: unused(),
    }),
    Effect.provideService(ProjectService.ProjectService, {
      create: unused,
      bootstrap: unused,
      update: unused,
      delete: unused,
      getByWorkspaceRoot: unused,
      workspaceScanDirectory: unused,
      snapshot: Effect.succeed({ projects: [project], updatedAt: NOW }),
      listPage: unused,
      getShell: unused,
      listShells: unused,
      getById: () => Effect.succeedSome(project),
      topologyRevision: Effect.succeed(0),
    }),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(NodeCrypto.layer),
  );
  return {
    relay,
    secrets,
    secretReads,
    currentShell,
    shellReads,
    publications,
    catchUp,
    desktopActiveUntilMs,
    desktopUnavailableEvents,
  };
});

describe("AgentAwarenessRelay", () => {
  it.effect("publishes the parent as needing approval while its subagent waits", () =>
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [THREAD_ID, shell({ status: "running" })],
          [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
        ]),
      );
      const setShell = (next: OrchestrationV2ThreadShell) =>
        Ref.update(shells, (current) => new Map(current).set(next.id, next));
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setShell(shell({ status: "completed" }));
      yield* setShell(waitingChild());
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);
      assert.isTrue(publications[1]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[1]?.state?.phase, "waiting_for_approval");

      // A rename keeps the same request's alert time, so the phone doesn't re-alert.
      yield* setShell(
        shell({
          status: "completed",
          title: "Renamed thread",
          updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.threadTitle, "Renamed thread");
      assert.equal(publications[2]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "completed");
    }),
  );

  it.effect("publishes the parent as needing input when its subagent raises a secret card", () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(NOW);
      const child = waitingChild({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("child-secret-card"),
          kind: "user_input",
          createdAt: now,
          blocking: true,
          userOnly: true,
        },
      });
      const parent = shell({ status: "completed" });
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) => Effect.succeed(threadId === child.id ? child : parent),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const runId = RunId.make("run:child-secret-card");
      // Recording a secret card emits only this event for the child.
      yield* Queue.offer(events, {
        id: EventId.make("event:child-secret-card"),
        type: "turn-item.updated",
        threadId: CHILD_THREAD_ID,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("child-secret-card"),
          threadId: CHILD_THREAD_ID,
          runId,
          nodeId: NodeId.make("node:child-secret-card"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "SMS code",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "SMS code",
          reason: "The agent needs the code.",
          secretStatus: "pending",
        },
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.isTrue(publications[0]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[0]?.state?.phase, "waiting_for_input");
    }),
  );

  it.effect(
    "clears the parent's input wait when the user steers its subagent past a link card",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe(NOW);
        let child = waitingChild({
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("child-link-card"),
            kind: "user_input",
            createdAt: now,
            blocking: true,
            userOnly: true,
          },
        });
        const parent = shell({ status: "completed" });
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const { relay, publications } = yield* makeTestRelay({
          readShell: (threadId) => Effect.succeed(threadId === child.id ? child : parent),
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        });
        yield* relay.start();
        yield* Queue.take(pulls);
        const runId = RunId.make("run:child-link-card");
        const item = {
          threadId: CHILD_THREAD_ID,
          runId,
          nodeId: NodeId.make("node:child-link-card"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          startedAt: now,
          updatedAt: now,
        } as const;
        yield* Queue.offer(events, {
          id: EventId.make("event:child-link-card"),
          type: "turn-item.updated",
          threadId: CHILD_THREAD_ID,
          runId,
          occurredAt: now,
          payload: {
            ...item,
            id: TurnItemId.make("child-link-card"),
            ordinal: 1,
            status: "waiting",
            completedAt: null,
            type: "link_request",
            url: "https://example.com/login",
            label: "Sign in",
            reason: "The agent needs you to sign in.",
            linkStatus: "pending",
          },
        });
        yield* Queue.take(pulls);
        yield* relay.drain;
        assert.equal(publications[0]?.state?.phase, "waiting_for_input");

        // Steering a running child records only these events for it; the
        // projection then stops counting the link card as pending.
        child = waitingChild({ pendingRuntimeRequest: null });
        yield* Queue.offer(events, {
          id: EventId.make("event:child-steer"),
          type: "turn-item.updated",
          threadId: CHILD_THREAD_ID,
          runId,
          occurredAt: now,
          payload: {
            ...item,
            id: TurnItemId.make("child-steer"),
            ordinal: 2,
            status: "completed",
            completedAt: now,
            createdBy: "user",
            creationSource: "web",
            type: "user_message",
            messageId: MessageId.make("message:child-steer"),
            inputIntent: "steer",
            text: "Skip the login.",
            attachments: [],
          },
        });
        yield* Queue.take(pulls);
        // The relay confirms a move into completed before publishing it.
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.phase, "completed");
      }),
  );

  it.effect("republishes a completed parent for its waiting child after a relink", () =>
    Effect.gen(function* () {
      const parent = shell({ status: "completed" });
      const child = waitingChild();
      const { relay, secrets, publications } = yield* makeTestRelay({
        catchUpThreads: [parent, child],
        readShell: (id) => Effect.succeed(id === child.id ? child : parent),
      });
      yield* relay.start();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.equal(publications[0]?.state?.phase, "waiting_for_approval");

      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.requestCatchUp();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.phase, "waiting_for_approval");
    }),
  );

  it.effect("keeps a child's alert time when the parent's own request comes and goes", () =>
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [THREAD_ID, shell()],
          [CHILD_THREAD_ID, waitingChild()],
        ]),
      );
      const setParent = (next: OrchestrationV2ThreadShell) =>
        Ref.update(shells, (current) => new Map(current).set(THREAD_ID, next));
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* setParent(
        shell({
          updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("parent-request"),
            kind: "command",
            createdAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
          },
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      yield* setParent(shell({ updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z") }));
      yield* relay.publishThread(THREAD_ID);
      assert.deepStrictEqual(
        publications.map(({ state }) => state?.phase),
        ["waiting_for_approval", "waiting_for_approval", "waiting_for_approval"],
      );
      assert.equal(publications[2]?.state?.updatedAt, publications[0]?.state?.updatedAt);
    }),
  );

  it.effect("coalesces queued updates and reruns a thread dirtied during publishing", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const rerunStarted = yield* Deferred.make<void>();
      const releaseRerun = yield* Deferred.make<void>();
      const processed: Array<{ threadId: ThreadId; revision: number }> = [];
      let revision = 1;
      const worker = yield* AgentAwarenessRelay.makeAgentAwarenessPublishWorker((threadId) =>
        Effect.gen(function* () {
          const currentRevision = revision;
          const index = processed.length;
          processed.push({ threadId, revision: currentRevision });
          if (index === 0) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          } else if (threadId === THREAD_ID) {
            yield* Deferred.succeed(rerunStarted, undefined);
            yield* Deferred.await(releaseRerun);
          }
        }),
      );
      yield* worker.enqueue(THREAD_ID);
      yield* Deferred.await(started);
      revision = 2;
      for (let i = 0; i < 100; i++) {
        yield* worker.enqueue(SECOND_THREAD_ID);
        yield* worker.enqueue(THREAD_ID);
      }
      const drained = yield* Deferred.make<void>();
      const draining = yield* worker.drain.pipe(
        Effect.andThen(Deferred.succeed(drained, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(rerunStarted);
      assert.isFalse(yield* Deferred.isDone(drained));
      yield* Deferred.succeed(releaseRerun, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(processed, [
        { threadId: THREAD_ID, revision: 1 },
        { threadId: SECOND_THREAD_ID, revision: 2 },
        { threadId: THREAD_ID, revision: 2 },
      ]);
    }),
  );

  it.effect("deduplicates state and republishes title changes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ updatedAt: DateTime.makeUnsafe("2026-09-04T13:00:00Z") }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell({ title: "Renamed thread" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Renamed thread");
    }),
  );

  it.effect("republishes unchanged state with fresh credentials after relinking", () =>
    Effect.gen(function* () {
      const { relay, secrets, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[0]?.authorization, "Bearer credential-1");
      assert.equal(publications[1]?.authorization, "Bearer credential-2");
      yield* secrets.set(
        RELAY_URL_SECRET,
        new TextEncoder().encode("https://new-relay.example.test"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
      assert.isTrue(publications[2]?.url.startsWith("https://new-relay.example.test/") ?? false);
    }),
  );

  it.effect.each(["completed", "failed"] as const)(
    "publishes a tombstone when a %s thread is settled through a domain event",
    (status) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const { relay, currentShell, publications } = yield* makeTestRelay({
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        });
        yield* relay.start();
        yield* Queue.take(pulls);
        yield* relay.publishThread(THREAD_ID);
        const terminal = shell({ status });
        yield* Ref.set(currentShell, terminal);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications[1]?.state?.phase, status);

        const now = yield* DateTime.now;
        const settled = {
          ...terminal,
          settledOverride: "settled" as const,
          settledAt: now,
          lastVisitedAt: null,
        };
        yield* Ref.set(currentShell, settled);
        yield* Queue.offer(events, {
          id: EventId.make("event:settled"),
          type: "thread.settled",
          threadId: THREAD_ID,
          occurredAt: now,
          payload: settled,
        });
        yield* Queue.take(pulls);
        yield* relay.drain;
        assert.equal(publications.length, 2);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        assert.equal(publications[2]?.state, null);
      }),
  );

  it.effect("holds a completion through a continuation gap, then publishes it once", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell());
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running"],
      );

      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "completed"],
      );
    }),
  );

  it.effect(
    "clears a completion that landed while snoozed, even when processed after the wake",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const snooze = {
          snoozedAt: DateTime.makeUnsafe(NOW),
          snoozedUntil: DateTime.makeUnsafe("2026-09-04T13:00:00.000Z"),
        };
        yield* Ref.set(currentShell, shell(snooze));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("2 hours");
        yield* Ref.set(
          currentShell,
          shell({
            ...snooze,
            status: "completed",
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:30:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );
      }),
  );

  it.effect(
    "clears a live card without alerting completion when the thread settles during the hold",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        yield* relay.publishThread(THREAD_ID);
        const completed = shell({ status: "completed" });
        yield* Ref.set(currentShell, completed);
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, {
          ...completed,
          settledOverride: "settled",
          settledAt: yield* DateTime.now,
          lastVisitedAt: null,
        });
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );

        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );
      }),
  );

  it.effect("publishes a cleared thread's tombstone once while it stays cleared", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", null],
      );

      for (let i = 0; i < 3; i++) {
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      }
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", null],
      );
    }),
  );

  it.effect("does not alert an old completion after publishing its thread's tombstone", () =>
    Effect.gen(function* () {
      const oldCompleted = shell({
        status: "completed",
        latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
      });
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* Ref.set(currentShell, {
        ...oldCompleted,
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(NOW),
        lastVisitedAt: null,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state),
        [null],
      );

      yield* Ref.set(currentShell, oldCompleted);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state),
        [null],
      );
    }),
  );

  it.effect(
    "stays silent when a completion settles during its hold after an earlier tombstone",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const settledAt = DateTime.makeUnsafe(NOW);
        yield* Ref.set(currentShell, {
          ...shell({ status: "completed" }),
          settledOverride: "settled",
          settledAt,
          lastVisitedAt: null,
        });
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;

        const completed = shell({
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:06.000Z"),
        });
        yield* Ref.set(currentShell, completed);
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, {
          ...completed,
          settledOverride: "settled",
          settledAt,
          lastVisitedAt: null,
        });
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          [null],
        );
      }),
  );

  it.effect("drops a held completion when a queued continuation hides the thread", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "queued" }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.notInclude(
        publications.map((publication) => publication.state?.phase ?? null),
        "completed",
      );
    }),
  );

  it.effect(
    "clears a live card instead of alerting when a failed completion settles before retry",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 2
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.publishThread(THREAD_ID);
        const completed = shell({ status: "completed" });
        yield* Ref.set(currentShell, completed);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        yield* Ref.set(currentShell, {
          ...completed,
          settledOverride: "settled",
          settledAt: yield* DateTime.now,
          lastVisitedAt: null,
        });
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed", null],
        );

        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", "completed", null],
        );
      }),
  );

  it.effect("delivers a completion once the network returns after the retry budget runs out", () =>
    Effect.gen(function* () {
      let networkUp = true;
      const delivered: Array<string | null> = [];
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) => {
          if (!networkUp) throw new TypeError("fetch failed: getaddrinfo EAI_AGAIN");
          delivered.push(publications[attempt - 1]?.state?.phase ?? null);
          return Response.json({ ok: true, deliveries: [] });
        },
      });
      yield* relay.publishThread(THREAD_ID);
      networkUp = false;
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      for (const delay of [
        "1 second",
        "2 seconds",
        "4 seconds",
        "8 seconds",
        "16 seconds",
      ] as const) {
        yield* TestClock.adjust(delay);
        yield* relay.drain;
      }
      assert.equal(publications.length, 7);
      assert.deepEqual(delivered, ["running"]);

      networkUp = true;
      yield* TestClock.adjust("10 minutes");
      yield* relay.drain;
      assert.deepEqual(delivered, ["running", "completed"]);
    }),
  );

  it.effect("keeps settled live work until its awaited monitor finishes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const held = shell({
        status: "completed",
        settledOverride: "settled",
        pendingBackgroundTasks: [{ taskId: "watch", kind: "monitor", awaited: true }],
      });
      yield* Ref.set(currentShell, held);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.equal(publications[0]?.state?.phase, "running");

      yield* Ref.set(currentShell, { ...held, pendingBackgroundTasks: [] });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state, null);
    }),
  );
  it.effect("publishes a held completion when its background item ends, not on tool output", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, shellReads, publications } = yield* makeTestRelay({
        readShell: (threadId) => store.getThreadShell(threadId).pipe(Effect.orDie),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const deliver = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
        yield* store.apply(event);
        yield* Queue.offer(events, event);
        yield* Queue.take(pulls);
        yield* relay.drain;
      });

      const now = yield* DateTime.now;
      const runId = RunId.make("run:held-item");
      const run = {
        id: runId,
        threadId: THREAD_ID,
        ordinal: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
        providerThreadId: null,
        userMessageId: MessageId.make("message:held-item"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const item = (
        id: string,
        fields: Pick<OrchestrationV2TurnItem, "status"> &
          (
            | { readonly type: "dynamic_tool"; readonly toolName: string; readonly input: unknown }
            | {
                readonly type: "assistant_message";
                readonly messageId: MessageId;
                readonly text: string;
                readonly streaming: boolean;
              }
          ),
      ): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(id),
        threadId: THREAD_ID,
        runId,
        nodeId: NodeId.make("node:held-item"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        ...fields,
      });
      const itemEvent = (id: string, payload: OrchestrationV2TurnItem) =>
        ({
          id: EventId.make(id),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          runId,
          occurredAt: now,
          payload,
        }) satisfies OrchestrationV2DomainEvent;
      const background = { type: "dynamic_tool" as const, toolName: "watch", input: {} };

      yield* deliver({
        id: EventId.make("event:held-item:thread"),
        type: "thread.created",
        threadId: THREAD_ID,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: THREAD_ID,
          projectId: PROJECT_ID,
          title: "Thread",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* deliver({
        id: EventId.make("event:held-item:run"),
        type: "run.created",
        threadId: THREAD_ID,
        runId,
        occurredAt: now,
        payload: run,
      });
      yield* deliver(
        itemEvent("event:held-item:tool", item("item:tool", { ...background, status: "running" })),
      );
      yield* deliver({
        id: EventId.make("event:held-item:run-completed"),
        type: "run.updated",
        threadId: THREAD_ID,
        runId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running"],
      );

      const readsBeforeOutput = shellReads.length;
      yield* deliver(
        itemEvent(
          "event:held-item:reply",
          item("item:reply", {
            type: "assistant_message",
            messageId: MessageId.make("message:held-item:reply"),
            text: "Still watching",
            streaming: true,
            status: "running",
          }),
        ),
      );
      yield* deliver(
        itemEvent("event:held-item:tick", item("item:tool", { ...background, status: "running" })),
      );
      assert.equal(shellReads.length, readsBeforeOutput);

      yield* deliver(
        itemEvent("event:held-item:end", item("item:tool", { ...background, status: "completed" })),
      );
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "completed"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layer),
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );

  it.effect(
    "suppresses alerts while desktop is active and automatically republishes active waits when idle or locked",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
        const {
          relay,
          currentShell,
          publications,
          desktopActiveUntilMs,
          desktopUnavailableEvents,
        } = yield* makeTestRelay({
          desktopActive: true,
        });
        yield* Ref.set(
          currentShell,
          shell({
            status: "waiting",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-1"),
              kind: "permission",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(publications, []);

        yield* TestClock.adjust("120 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["waiting_for_approval"],
        );

        const nowMs = (yield* DateTime.now).epochMilliseconds;
        yield* Ref.set(desktopActiveUntilMs, nowMs + 120_000);
        yield* Ref.set(
          currentShell,
          shell({
            status: "waiting",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-2"),
              kind: "user_input",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["waiting_for_approval"],
        );

        yield* Ref.set(desktopActiveUntilMs, null);
        yield* Queue.offer(desktopUnavailableEvents, undefined);
        yield* TestClock.adjust("0 millis");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["waiting_for_approval", "waiting_for_input"],
        );
      }),
  );

  it.effect(
    "preserves live cards for active threads and retries silent clear on completion when desktop becomes active",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW)));
        let attempts = 0;
        const { relay, currentShell, publications, desktopActiveUntilMs } = yield* makeTestRelay({
          respond: () => {
            attempts += 1;
            return attempts === 2
              ? new Response("temporary error", { status: 500 })
              : Response.json({ ok: true, deliveries: [] });
          },
        });
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running"],
        );

        const nowMs = (yield* DateTime.now).epochMilliseconds;
        yield* Ref.set(desktopActiveUntilMs, nowMs + 120_000);
        yield* Ref.set(currentShell, shell({ status: "starting" }));
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running"],
        );

        yield* Ref.set(
          currentShell,
          shell({
            status: "waiting",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-live-1"),
              kind: "permission",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running"],
        );

        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:10.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );

        // Even if desktop activity expires before the retry runs, the retry still clears silently.
        yield* Ref.set(desktopActiveUntilMs, null);
        yield* TestClock.adjust("2 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null, null],
        );

        yield* TestClock.adjust("120 seconds");
        yield* relay.drain;
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null, null],
        );

        // Newer work after desktop goes idle publishes normally again.
        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            latestRunId: RunId.make("run-2"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:03:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null, null, "completed"],
        );

        // A terminal completion suppressed with no live card also does not replay after desktop expires.
        const activeNowMs = (yield* DateTime.now).epochMilliseconds;
        yield* Ref.set(desktopActiveUntilMs, activeNowMs + 120_000);
        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            latestRunId: RunId.make("run-3"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:04:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(
          currentShell,
          shell({
            status: "completed",
            latestRunId: RunId.make("run-4"),
            latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:05:00.000Z"),
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(desktopActiveUntilMs, null);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.deepEqual(
          publications.map((publication) => publication.state?.phase ?? null),
          ["running", null, null, "completed", null],
        );
      }),
  );

  it.effect(
    "suppresses historical completion when promoting a completed side chat, and re-parents waiting subagents",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe(NOW);
        const sideChatId = ThreadId.make("thread:side-chat-promoted");
        const grandchildId = ThreadId.make("thread:side-chat-subagent");
        const sideChatRunId = RunId.make("run:side-chat-1");
        const shells = yield* Ref.make(
          new Map<ThreadId, ProjectionStore.AgentAwarenessThread>([
            [THREAD_ID, shell({ status: "completed" })],
            [
              sideChatId,
              shell({
                id: sideChatId,
                status: "completed",
                latestRunId: sideChatRunId,
                latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:05.000Z"),
                lineage: {
                  parentThreadId: THREAD_ID,
                  relationshipToParent: "fork",
                  rootThreadId: THREAD_ID,
                  sideChat: true,
                },
              }),
            ],
            [
              grandchildId,
              waitingChild({
                id: grandchildId,
                lineage: {
                  parentThreadId: sideChatId,
                  relationshipToParent: "subagent",
                  rootThreadId: THREAD_ID,
                },
              }),
            ],
          ]),
        );
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const { relay, publications } = yield* makeTestRelay({
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        });
        yield* relay.start();
        yield* Queue.take(pulls);

        // Waiting subagent under the side chat initially rolls up to the parent thread.
        yield* relay.publishThread(grandchildId);
        yield* relay.drain;
        assert.equal(publications.at(-1)?.state?.threadId, THREAD_ID);
        assert.equal(publications.at(-1)?.state?.phase, "waiting_for_approval");

        // Promote the side chat while its subagent is waiting: the approval moves to the promoted
        // thread, and the old parent clears its waiting state.
        yield* Ref.update(shells, (current) => {
          const next = new Map(current);
          const existing = next.get(sideChatId)!;
          const { sideChat: _sideChat, ...promotedLineage } = existing.lineage;
          next.set(sideChatId, {
            ...existing,
            lineage: promotedLineage,
            promotedTerminalRunId: sideChatRunId,
          });
          return next;
        });
        yield* Queue.offer(events, {
          id: EventId.make("event:promote-side-chat"),
          type: "thread.metadata-updated",
          threadId: sideChatId,
          occurredAt: now,
          payload: {} as never,
        });
        yield* Queue.take(pulls);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        const promotedPub = publications.find((pub) => pub.state?.threadId === sideChatId);
        assert.equal(promotedPub?.state?.phase, "waiting_for_approval");
        const oldParentLast = [...publications]
          .reverse()
          .find((pub) => pub.url.endsWith(`/${encodeURIComponent(THREAD_ID)}`));
        assert.notEqual(oldParentLast?.state?.phase, "waiting_for_approval");

        // Once the subagent stops waiting, the promoted thread clears instead of alerting its
        // pre-promotion completion.
        yield* Ref.update(shells, (current) => {
          const next = new Map(current);
          const existing = next.get(grandchildId)!;
          next.set(grandchildId, { ...existing, pendingRuntimeRequest: null });
          return next;
        });
        yield* relay.publishThread(grandchildId);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        const promotedLast = [...publications]
          .reverse()
          .find((pub) => pub.url.endsWith(`/${encodeURIComponent(sideChatId)}`));
        assert.isNull(promotedLast?.state ?? null);

        // Promoting a completed side chat with no waiting subagent does not alert its old completion.
        const quietSideChatId = ThreadId.make("thread:side-chat-quiet");
        const quietRunId = RunId.make("run:quiet-1");
        yield* Ref.update(shells, (current) => {
          const next = new Map(current);
          next.set(quietSideChatId, {
            ...shell({
              id: quietSideChatId,
              status: "completed",
              latestRunId: quietRunId,
              latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:05.000Z"),
              lineage: {
                parentThreadId: THREAD_ID,
                relationshipToParent: "fork",
                rootThreadId: THREAD_ID,
              },
            }),
            promotedTerminalRunId: quietRunId,
          });
          return next;
        });
        yield* Queue.offer(events, {
          id: EventId.make("event:promote-quiet-side-chat"),
          type: "thread.metadata-updated",
          threadId: quietSideChatId,
          occurredAt: now,
          payload: {} as never,
        });
        yield* Queue.take(pulls);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.isUndefined(
          publications.find((pub) => pub.url.endsWith(`/${encodeURIComponent(quietSideChatId)}`)),
        );

        // Startup catch-up also ignores pre-promotion terminal runs.
        const activeIds = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
          environmentId: EnvironmentId.make("relay-env"),
          startedAt: DateTime.toEpochMillis(now),
          projects: [{ id: PROJECT_ID, title: "Project" }],
          threads: [(yield* Ref.get(shells)).get(quietSideChatId)!],
        });
        assert.deepEqual(activeIds, []);

        // A metadata update during a normal thread's 5-second completion hold must not drop it.
        const normalThreadId = ThreadId.make("thread:normal-completion-with-rename");
        yield* Ref.update(shells, (current) => {
          const next = new Map(current);
          next.set(
            normalThreadId,
            shell({
              id: normalThreadId,
              status: "completed",
              latestRunId: RunId.make("run:normal-1"),
              latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:15.000Z"),
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: normalThreadId,
              },
            }),
          );
          return next;
        });
        yield* Queue.offer(events, {
          id: EventId.make("event:normal-run-completed"),
          type: "run.updated",
          threadId: normalThreadId,
          runId: RunId.make("run:normal-1"),
          occurredAt: now,
          payload: {} as never,
        });
        yield* Queue.take(pulls);
        yield* relay.drain;
        yield* Queue.offer(events, {
          id: EventId.make("event:normal-rename-during-hold"),
          type: "thread.metadata-updated",
          threadId: normalThreadId,
          occurredAt: now,
          payload: {} as never,
        });
        yield* Queue.take(pulls);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(
          publications.find((pub) => pub.state?.threadId === normalThreadId)?.state?.phase,
          "completed",
        );
      }),
  );

  it.effect(
    "preserves promotion suppression and subagent reparenting across a failed first publish",
    () =>
      Effect.gen(function* () {
        const waitingSideChatId = ThreadId.make("thread:retry-waiting-side-chat");
        const quietSideChatId = ThreadId.make("thread:retry-quiet-side-chat");
        const grandchildId = ThreadId.make("thread:retry-grandchild");
        const quietRunId = RunId.make("run:retry-quiet-1");
        const shells = yield* Ref.make(
          new Map<ThreadId, ProjectionStore.AgentAwarenessThread>([
            [THREAD_ID, shell({ status: "completed" })],
            [
              waitingSideChatId,
              shell({
                id: waitingSideChatId,
                status: "completed",
                latestRunId: RunId.make("run:retry-waiting-1"),
                latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:05.000Z"),
                lineage: {
                  parentThreadId: THREAD_ID,
                  relationshipToParent: "fork",
                  rootThreadId: THREAD_ID,
                  sideChat: true,
                },
              }),
            ],
            [
              grandchildId,
              waitingChild({
                id: grandchildId,
                lineage: {
                  parentThreadId: waitingSideChatId,
                  relationshipToParent: "subagent",
                  rootThreadId: THREAD_ID,
                },
              }),
            ],
            [
              quietSideChatId,
              {
                ...shell({
                  id: quietSideChatId,
                  status: "completed",
                  latestRunId: quietRunId,
                  latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:05.000Z"),
                  lineage: {
                    parentThreadId: THREAD_ID,
                    relationshipToParent: "fork",
                    rootThreadId: THREAD_ID,
                  },
                }),
                promotedTerminalRunId: quietRunId,
              },
            ],
          ]),
        );
        let failConfigReads = false;
        const { relay, publications } = yield* makeTestRelay({
          failSecretRead: (name) => failConfigReads && name === RELAY_URL_SECRET,
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
        });

        // Track waiting subagent under the side chat before promotion.
        yield* relay.publishThread(grandchildId);
        yield* relay.drain;
        assert.equal(publications.at(-1)?.state?.threadId, THREAD_ID);
        assert.equal(publications.at(-1)?.state?.phase, "waiting_for_approval");

        // Promote the waiting side chat and fail the first config read for both promoted threads.
        yield* Ref.update(shells, (current) => {
          const next = new Map(current);
          const existing = next.get(waitingSideChatId)!;
          const { sideChat: _sideChat, ...promotedLineage } = existing.lineage;
          next.set(waitingSideChatId, {
            ...existing,
            lineage: promotedLineage,
            promotedTerminalRunId: existing.latestRunId,
          });
          return next;
        });
        failConfigReads = true;
        yield* relay.publishThread(waitingSideChatId);
        yield* relay.publishThread(quietSideChatId);
        yield* relay.drain;

        // Recover config reads and let scheduled retries run.
        failConfigReads = false;
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;

        assert.equal(
          publications.find((pub) => pub.state?.threadId === waitingSideChatId)?.state?.phase,
          "waiting_for_approval",
        );
        const oldParentLast = [...publications]
          .reverse()
          .find((pub) => pub.url.endsWith(`/${encodeURIComponent(THREAD_ID)}`));
        assert.notEqual(oldParentLast?.state?.phase, "waiting_for_approval");
        assert.isUndefined(
          publications.find((pub) => pub.url.endsWith(`/${encodeURIComponent(quietSideChatId)}`)),
        );
      }),
  );

  it.effect(
    "does not scan unrelated waiting subagents on ordinary listed-thread metadata updates",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe(NOW);
        const otherThreadId = ThreadId.make("thread:other-listed");
        const unrelatedChildId = ThreadId.make("thread:unrelated-waiting-subagent");
        const shells = yield* Ref.make(
          new Map<ThreadId, ProjectionStore.AgentAwarenessThread>([
            [THREAD_ID, shell({ status: "running" })],
            [otherThreadId, shell({ id: otherThreadId, status: "running" })],
            [
              unrelatedChildId,
              waitingChild({
                id: unrelatedChildId,
                lineage: {
                  parentThreadId: THREAD_ID,
                  relationshipToParent: "subagent",
                  rootThreadId: THREAD_ID,
                },
              }),
            ],
          ]),
        );
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const pulls = yield* Queue.unbounded<void>();
        const { relay, shellReads } = yield* makeTestRelay({
          readShell: (threadId) =>
            Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
          domainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        });
        yield* relay.start();
        yield* Queue.take(pulls);

        yield* relay.publishThread(unrelatedChildId);
        yield* relay.drain;
        shellReads.length = 0;

        yield* Queue.offer(events, {
          id: EventId.make("event:ordinary-rename"),
          type: "thread.metadata-updated",
          threadId: otherThreadId,
          occurredAt: now,
          payload: {} as never,
        });
        yield* Queue.take(pulls);
        yield* relay.drain;

        assert.deepEqual(shellReads, [otherThreadId]);
      }),
  );

  it.effect("handles completions queued before promotion and arriving during promotion reads", () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(NOW);
      const blockerId = ThreadId.make("thread:queue-blocker");
      const preQueuedId = ThreadId.make("thread:completed-before-promotion");
      const postReadId = ThreadId.make("thread:completed-during-promotion-read");
      const preRunId = RunId.make("run:pre-promotion-1");
      const postRun1 = RunId.make("run:post-read-1");
      const postRun2 = RunId.make("run:post-read-2");
      const blockerEntered = yield* Deferred.make<void>();
      const releaseBlocker = yield* Deferred.make<void>();
      const postReadEntered = yield* Deferred.make<void>();
      const releasePostRead = yield* Deferred.make<void>();
      let postReadCount = 0;

      const shells = yield* Ref.make(
        new Map<ThreadId, ProjectionStore.AgentAwarenessThread>([
          [blockerId, shell({ id: blockerId, status: "running" })],
          [
            preQueuedId,
            {
              ...shell({
                id: preQueuedId,
                status: "completed",
                latestRunId: preRunId,
                latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:05.000Z"),
                lineage: {
                  parentThreadId: THREAD_ID,
                  relationshipToParent: "fork",
                  rootThreadId: THREAD_ID,
                },
              }),
              promotedTerminalRunId: preRunId,
            },
          ],
          [
            postReadId,
            {
              ...shell({
                id: postReadId,
                status: "completed",
                latestRunId: postRun1,
                latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:05.000Z"),
                lineage: {
                  parentThreadId: THREAD_ID,
                  relationshipToParent: "fork",
                  rootThreadId: THREAD_ID,
                },
              }),
              promotedTerminalRunId: postRun1,
            },
          ],
        ]),
      );
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Effect.gen(function* () {
            if (threadId === blockerId) {
              yield* Deferred.succeed(blockerEntered, undefined);
              yield* Deferred.await(releaseBlocker);
            }
            if (threadId === postReadId && postReadCount === 0) {
              postReadCount += 1;
              yield* Deferred.succeed(postReadEntered, undefined);
              yield* Deferred.await(releasePostRead);
            }
            return (yield* Ref.get(shells)).get(threadId) ?? null;
          }),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);

      // Ordering A: pre-promotion run.updated and promotion thread.metadata-updated coalesce
      // while the worker is busy; the pre-promotion run stays suppressed.
      yield* Queue.offer(events, {
        id: EventId.make("event:blocker"),
        type: "run.updated",
        threadId: blockerId,
        runId: RunId.make("run:blocker"),
        occurredAt: now,
        payload: {} as never,
      });
      yield* Queue.take(pulls);
      yield* Deferred.await(blockerEntered);

      yield* Queue.offer(events, {
        id: EventId.make("event:pre-run-completed"),
        type: "run.updated",
        threadId: preQueuedId,
        runId: preRunId,
        occurredAt: now,
        payload: {} as never,
      });
      yield* Queue.take(pulls);
      yield* Queue.offer(events, {
        id: EventId.make("event:pre-promoted"),
        type: "thread.metadata-updated",
        threadId: preQueuedId,
        occurredAt: now,
        payload: {} as never,
      });
      yield* Queue.take(pulls);

      yield* Deferred.succeed(releaseBlocker, undefined);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.isUndefined(
        publications.find((pub) => pub.url.endsWith(`/${encodeURIComponent(preQueuedId)}`)),
      );

      // Ordering B: a post-promotion completion arrives while promotion's awaited read is in
      // flight; the newer run must still notify.
      yield* Queue.offer(events, {
        id: EventId.make("event:post-promoted"),
        type: "thread.metadata-updated",
        threadId: postReadId,
        occurredAt: now,
        payload: {} as never,
      });
      yield* Queue.take(pulls);
      yield* Deferred.await(postReadEntered);

      yield* Ref.update(shells, (current) => {
        const next = new Map(current);
        const existing = next.get(postReadId)!;
        next.set(postReadId, {
          ...existing,
          latestRunId: postRun2,
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:10.000Z"),
        });
        return next;
      });
      yield* Queue.offer(events, {
        id: EventId.make("event:post-run-completed"),
        type: "run.updated",
        threadId: postReadId,
        runId: postRun2,
        occurredAt: now,
        payload: {} as never,
      });
      yield* Queue.take(pulls);

      yield* Deferred.succeed(releasePostRead, undefined);
      yield* relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(
        publications.find((pub) => pub.state?.threadId === postReadId)?.state?.phase,
        "completed",
      );
    }),
  );

  it.effect("alerts once while a finished subagent waits on the user to act", () =>
    Effect.gen(function* () {
      const login = { taskId: "login", kind: "command" as const, awaited: true as const };
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            THREAD_ID,
            shell({
              status: "completed",
              pendingBackgroundTasks: [
                { taskId: "child", kind: "subagent", childThreadId: CHILD_THREAD_ID },
              ],
            }),
          ],
          [CHILD_THREAD_ID, waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null })],
        ]),
      );
      const setChild = (overrides: Partial<OrchestrationV2ThreadShell>) =>
        Ref.update(shells, (current) =>
          new Map(current).set(
            CHILD_THREAD_ID,
            waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null, ...overrides }),
          ),
        );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setChild({ pendingBackgroundTasks: [{ ...login, needsUserAction: true }] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "waiting_for_input"],
      );

      // Roster churn on the same wait does not alert again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true },
          { taskId: "dev", kind: "command" },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);

      // A newer mark behind the first one in the roster is a new wait and alerts again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true, needsUserActionAt: "2026-09-04T12:00:10.000Z" },
          {
            taskId: "dev",
            kind: "command",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: "2026-09-04T12:00:20.000Z",
          },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.phase, "waiting_for_input");
      assert.equal(publications[2]?.state?.updatedAt, "2026-09-04T12:02:00.000Z");

      yield* setChild({ pendingBackgroundTasks: [] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "running");
    }),
  );

  it.effect("stops publishing after the relay rejects the link until it is relinked", () =>
    Effect.gen(function* () {
      let rejectLink = true;
      const { relay, secrets, publications } = yield* makeTestRelay({
        respond: () =>
          rejectLink
            ? Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "not_authorized",
                  traceId: "trace",
                },
                { status: 401 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("10 minutes");
      yield* relay.publishThread(THREAD_ID);
      yield* relay.drain;
      assert.equal(publications.length, 1);

      rejectLink = false;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
    }),
  );

  it.effect("pauses all publishing for the relay's retry-after, then publishes once", () =>
    Effect.gen(function* () {
      let rateLimited = true;
      const { relay, publications } = yield* makeTestRelay({
        respond: () =>
          rateLimited
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status: 429 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      // Neither the usual 1 s retry nor a fresh update reaches the relay during the pause.
      rateLimited = false;
      yield* TestClock.adjust("30 seconds");
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      yield* TestClock.adjust("30 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 2);
    }),
  );
});

it.effect("catches up after startup without polling after success", () =>
  Effect.gen(function* () {
    const { relay, secrets, secretReads, catchUp, publications } = yield* makeTestRelay({
      catchUpThreads: [shell()],
    });
    yield* relay.start();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);
    assert.equal(publications.length, 1);
    assert.include(publications[0]?.state, {
      threadId: THREAD_ID,
      projectTitle: "Project",
      threadTitle: "Thread",
      phase: "running",
    });

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    assert.equal(catchUp.activitySnapshotReads, 1);

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    assert.equal(catchUp.activitySnapshotReads, 2);

    const readsBeforeIdle = secretReads.length;
    yield* TestClock.adjust("10 minutes");
    assert.equal(catchUp.activitySnapshotReads, 2);
    assert.equal(secretReads.length, readsBeforeIdle);

    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 3);
    assert.equal(publications.length, 2);
    assert.equal(publications[1]?.state?.threadId, THREAD_ID);
  }),
);

const setRedactRelayActivityEnv = (value: string) => {
  const previous = process.env.T3CODE_REDACT_RELAY_ACTIVITY;
  process.env.T3CODE_REDACT_RELAY_ACTIVITY = value;
  return () => {
    if (previous === undefined) {
      delete process.env.T3CODE_REDACT_RELAY_ACTIVITY;
    } else {
      process.env.T3CODE_REDACT_RELAY_ACTIVITY = previous;
    }
  };
};

it.effect("redacts project, thread, and model titles when T3CODE_REDACT_RELAY_ACTIVITY=true", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => setRedactRelayActivityEnv("true")),
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        yield* Ref.set(currentShell, shell({ title: "Secret feature work" }));
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);
        assert.include(publications[0]?.state, {
          threadId: THREAD_ID,
          projectTitle: "Private project",
          threadTitle: "T3 Code",
          modelTitle: "Agent",
          phase: "running",
          deepLink: `/threads/relay-environment/${THREAD_ID}`,
        });

        yield* Ref.set(currentShell, shell({ title: "Another secret title" }));
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);
      }),
    (restore) => Effect.sync(restore),
  ),
);
