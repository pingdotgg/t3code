import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type Project,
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
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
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

const PublishPayload = Schema.Struct({
  state: Schema.NullOr(RelayAgentActivityState),
  replay: Schema.optional(Schema.Boolean),
});
const decodePublishPayload = Schema.decodeUnknownSync(Schema.fromJsonString(PublishPayload));

describe("startup agent activity", () => {
  it.effect("backfills pre-start completions silently", () =>
    Effect.gen(function* () {
      const { relay, publications } = yield* makeTestRelay({
        readShell: () =>
          Effect.succeed(
            shell({
              status: "completed",
              latestRunCompletedAt: DateTime.makeUnsafe("1969-12-31T00:00:00.000Z"),
            }),
          ),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      assert.equal(publications[0]?.replay, true);
    }),
  );
  it.each([30_000, 120_000])(
    "uses the current time for snoozes in a delayed backfill: elapsed=%s",
    (elapsed) => {
      const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
      const input = {
        environmentId: EnvironmentId.make("relay-env"),
        startedAt,
        now: startedAt + elapsed,
        projects: [{ id: PROJECT_ID, title: "Project" }],
        threads: [shell({ snoozedUntil: DateTime.makeUnsafe(startedAt + 60_000) })],
      };
      assert.deepEqual(
        AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds(input),
        elapsed < 60_000 ? [] : [THREAD_ID],
      );
    },
  );

  it("publishes active work and every result inside the retention window", () => {
    const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
    const oldCompleted = ThreadId.make("old-completed");
    const newCompleted = ThreadId.make("new-completed");
    const oldFailed = ThreadId.make("old-failed");
    const newFailed = ThreadId.make("new-failed");
    const ids = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
      environmentId: EnvironmentId.make("relay-env"),
      startedAt,
      now: startedAt + 60_000,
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
        shell({
          id: ThreadId.make("expired-failed"),
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-03T11:59:00.000Z"),
        }),
        shell({
          id: ThreadId.make("unread-completed"),
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
          lastVisitedAt: DateTime.makeUnsafe("2026-09-04T11:00:00.000Z"),
        }),
        shell({
          id: ThreadId.make("settled-completed"),
          status: "completed",
          settledOverride: "settled",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({ id: ThreadId.make("idle"), status: "idle" }),
        shell({ id: ThreadId.make("missing-project"), projectId: ProjectId.make("missing") }),
      ],
    });
    // Read and settled results still replace a row the relay may hold from before.
    assert.deepStrictEqual(ids, [
      THREAD_ID,
      oldCompleted,
      newCompleted,
      oldFailed,
      newFailed,
      ThreadId.make("unread-completed"),
      ThreadId.make("settled-completed"),
    ]);
  });
});

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (attempt: number) => Response;
    readonly linked?: boolean;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly catchUpThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly sharedSecrets?: ServerSecretStore.ServerSecretStore["Service"];
    readonly backfillThread?: OrchestrationV2ThreadShell;
  } = {},
) {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configContext = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), {
      prefix: "t3code-agent-awareness-relay-test-",
    }).pipe(Layer.provide(NodeServices.layer)),
  );
  const layerConfig = Layer.succeedContext(configContext);
  const layerSecretStore = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const baseSecrets =
    options.sharedSecrets ??
    (yield* ServerSecretStore.ServerSecretStore.pipe(Effect.provide(layerSecretStore)));
  if (options.sharedSecrets === undefined && options.linked !== false) {
    yield* baseSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* baseSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* baseSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* baseSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
  }
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    ...baseSecrets,
    get: (name) =>
      Effect.sync(() => {
        secretReads.push(name);
      }).pipe(Effect.andThen(baseSecrets.get(name))),
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(
    options.backfillThread ?? shell(),
  );
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads: AgentAwarenessRelay.AgentAwarenessSource["threads"] = {
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return {
              threads:
                options.catchUpThreads ?? (options.backfillThread ? [options.backfillThread] : []),
            };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
    streamDomainEvents: options.domainEvents ?? Stream.empty,
  };
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly replay?: boolean;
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
        replay: payload.replay ?? false,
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
  const currentProject = yield* Ref.make<Project>({
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  });
  const projects: AgentAwarenessRelay.AgentAwarenessSource["projects"] = {
    snapshot: Ref.get(currentProject).pipe(
      Effect.map((project) => ({ projects: [project], updatedAt: NOW })),
    ),
    getById: () => Ref.get(currentProject).pipe(Effect.asSome),
  };
  const layerSecrets = Layer.succeed(ServerSecretStore.ServerSecretStore, secrets);
  const relay = yield* AgentAwarenessRelay.makeWithSource({ threads, projects }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EnvironmentKeys.layer,
        ServerEnvironment.layerIdentity,
        FetchHttpClient.layer,
      ).pipe(
        Layer.provideMerge(layerSecrets),
        Layer.provide(layerConfig),
        Layer.provide(layerPlatform),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(layerPlatform),
  );
  return {
    relay,
    secrets,
    secretReads,
    currentShell,
    currentProject,
    shellReads,
    publications,
    catchUp,
  };
});

describe("AgentAwarenessRelay", () => {
  it.effect.each(["command", "user_input"] as const)(
    "publishes a second top-level %s wait that replaces the first",
    (kind) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const waitOn = (id: string, at: string) => {
          const time = DateTime.makeUnsafe(at);
          return Ref.set(
            currentShell,
            shell({
              updatedAt: time,
              pendingRuntimeRequest: { id: RuntimeRequestId.make(id), kind, createdAt: time },
            }),
          );
        };
        yield* waitOn("request-a", NOW);
        yield* relay.publishThread(THREAD_ID);
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* waitOn("request-b", "2026-09-04T12:01:00.000Z");
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.updatedAt, "2026-09-04T12:01:00.000Z");
      }),
  );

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

      // A second child's approval temporarily takes over the parent's alert.
      const later = DateTime.makeUnsafe("2026-09-04T12:02:00.000Z");
      const sibling = waitingChild({
        id: SECOND_THREAD_ID,
        updatedAt: later,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("sibling-request"),
          kind: "command",
          createdAt: later,
        },
      });
      yield* setShell(sibling);
      yield* relay.publishThread(SECOND_THREAD_ID);
      assert.equal(publications[3]?.state?.updatedAt, DateTime.formatIso(later));
      yield* setShell({ ...sibling, activityRunStatus: null, pendingRuntimeRequest: null });
      yield* relay.publishThread(SECOND_THREAD_ID);
      assert.equal(publications[4]?.state?.phase, "waiting_for_approval");
      assert.equal(publications[4]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 6);
      assert.equal(publications[5]?.state?.phase, "completed");
    }),
  );

  it.effect("republishes a completed parent for its waiting child after a relink", () =>
    Effect.gen(function* () {
      const parent = shell({ status: "completed" });
      const child = waitingChild();
      const { relay, secrets, publications } = yield* makeTestRelay({
        catchUpThreads: [child, parent],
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
    }).pipe(Effect.scoped),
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

  it.effect("reads a tool completion only when it can end background work", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, shellReads, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const send = (event: OrchestrationV2DomainEvent) =>
        Queue.offer(events, event).pipe(
          Effect.andThen(Queue.take(pulls)),
          Effect.andThen(relay.drain),
        );
      const now = yield* DateTime.now;
      const runId = RunId.make("run:foreground");
      const base = { threadId: THREAD_ID, occurredAt: now };
      const tool = {
        ...base,
        id: EventId.make("event:command"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("command"),
          type: "command_execution",
          threadId: THREAD_ID,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          input: "pwd",
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      } satisfies OrchestrationV2DomainEvent;
      const run = {
        ...base,
        id: EventId.make("event:running"),
        type: "run.updated",
        payload: {
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: shell().modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:run"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* send(tool);
      assert.lengthOf(shellReads, 1);
      yield* send(run);
      yield* send(tool);
      assert.lengthOf(shellReads, 2);
      yield* send({ ...run, payload: { ...run.payload, status: "completed", completedAt: now } });
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* send(tool);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "completed");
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

  it.effect("publishes secure-input transitions without sending the secret prompt", () =>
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
      const now = yield* DateTime.now;
      const request = {
        id: RuntimeRequestId.make("secret-input"),
        kind: "user_input" as const,
        createdAt: now,
        blocking: true,
      };
      for (const waiting of [true, false]) {
        yield* Ref.set(currentShell, shell({ pendingRuntimeRequest: waiting ? request : null }));
        yield* Queue.offer(events, {
          id: EventId.make(`secret-event-${waiting}`),
          type: "turn-item.updated",
          threadId: THREAD_ID,
          runId: RunId.make("secret-run"),
          occurredAt: now,
          payload: {
            id: TurnItemId.make("secret-input"),
            type: "secret_request",
            threadId: THREAD_ID,
            runId: RunId.make("secret-run"),
            nodeId: NodeId.make("secret-node"),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            startedAt: now,
            completedAt: waiting ? null : now,
            updatedAt: now,
            status: waiting ? "waiting" : "completed",
            label: "PRIVATE_LABEL",
            reason: "PRIVATE_REASON",
            secretStatus: waiting ? "pending" : "saved",
          },
        });
        yield* Queue.take(pulls);
        yield* relay.drain;
        assert.equal(publications.at(-1)?.state?.phase, waiting ? "waiting_for_input" : "running");
      }
      assert.equal(publications.length, 3);
      assert.isFalse(JSON.stringify(publications).includes("PRIVATE_LABEL"));
      assert.isFalse(JSON.stringify(publications).includes("PRIVATE_REASON"));
    }).pipe(Effect.scoped),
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

  it.effect(
    "re-publishes a long running thread every few minutes so its card never goes stale",
    () =>
      Effect.gen(function* () {
        const { relay, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.start();
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("3 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("1 minute");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.phase, "running");
        assert.notEqual(publications[1]?.state?.updatedAt, publications[0]?.state?.updatedAt);

        // A heartbeat the relay rejects is retried, not left for the next sweep.
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(publications.length, 4);
        assert.equal(publications[3]?.state?.phase, "running");
      }),
  );

  it.effect(
    "re-reads a waiting thread without repeating its alert, so renames still reach it",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, currentProject, publications } = yield* makeTestRelay();
        yield* relay.start();
        yield* Ref.set(
          currentShell,
          shell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("parent-request"),
              kind: "command",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[0]?.state?.phase, "waiting_for_approval");
        const before = publications.length;
        // A later thread event moves the thread's time without changing the wait.
        yield* Ref.update(currentShell, (thread) =>
          thread === null
            ? null
            : { ...thread, updatedAt: DateTime.makeUnsafe("2026-09-04T12:00:00.013Z") },
        );
        yield* TestClock.adjust("12 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before);

        // A project rename emits no thread event; the sweep picks it up with the wait's own time.
        yield* Ref.update(currentProject, (project) => ({ ...project, title: "Renamed project" }));
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before + 1);
        assert.equal(publications[before]?.state?.projectTitle, "Renamed project");
        assert.equal(publications[before]?.state?.updatedAt, publications[0]?.state?.updatedAt);
      }),
  );

  it.effect.each(["completed"] as const)(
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
        yield* Ref.set(currentShell, terminal);
        yield* Queue.offer(events, {
          id: EventId.make("event:pinned"),
          type: "thread.pinned",
          threadId: THREAD_ID,
          occurredAt: now,
          payload: { ...terminal, lastVisitedAt: null, settledAt: null },
        });
        yield* Queue.take(pulls);
        yield* relay.drain;
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.at(-1)?.state?.phase, status);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "publishes reading and marking unread immediately without another completion alert",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        yield* relay.publishThread(THREAD_ID);
        const completedAt = DateTime.makeUnsafe("1970-01-01T00:00:01.000Z");
        const completed = shell({
          status: "completed",
          latestRunCompletedAt: completedAt,
          lastVisitedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
        });
        yield* Ref.set(currentShell, completed);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.at(-1)?.state?.unread, true);
        yield* Ref.set(currentShell, { ...completed, lastVisitedAt: completedAt });
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 3);
        assert.equal(publications.at(-1)?.state?.unread, false);
        assert.equal(publications.at(-1)?.replay, true);
        yield* Ref.set(currentShell, completed);
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 4);
        assert.equal(publications.at(-1)?.state?.unread, true);
        assert.equal(publications.at(-1)?.replay, true);
      }),
  );

  it.effect("restores a snoozed result after startup backfill without an unsnooze event", () =>
    Effect.gen(function* () {
      const { relay, publications } = yield* makeTestRelay({
        backfillThread: shell({ status: "completed", snoozedUntil: DateTime.makeUnsafe(60_000) }),
      });
      yield* relay.start();
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 0);
      yield* TestClock.adjust("59 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "woke");
      assert.equal(publications.at(-1)?.replay, false);
    }).pipe(Effect.scoped),
  );

  it.effect("reschedules a changed snooze deadline and ignores the old deadline", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      const completed = shell({ status: "completed", snoozedUntil: DateTime.makeUnsafe(60_000) });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* Ref.set(currentShell, { ...completed, snoozedUntil: DateTime.makeUnsafe(120_000) });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      const before = publications.length;
      yield* TestClock.adjust("50 seconds");
      yield* relay.drain;
      assert.equal(publications.length, before);
      yield* TestClock.adjust("60 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "woke");
    }),
  );

  it.effect("restores a snoozed result at expiry without another domain event or alert", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.at(-1)?.state?.phase, "completed");
      yield* Ref.set(currentShell, {
        ...completed,
        snoozedUntil: DateTime.makeUnsafe(60_000),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state, null);
      yield* TestClock.adjust("55 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "woke");
      assert.equal(publications.at(-1)?.replay, false);
    }),
  );

  it.effect("does not mistake two untimestamped completions for the same result", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      for (let run = 0; run < 2; run++) {
        yield* Ref.set(currentShell, shell());
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, shell({ status: "completed", latestRunCompletedAt: null }));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      }
      const completions = publications.filter(
        (publication) => publication.state?.phase === "completed",
      );
      assert.equal(completions.length, 2);
      assert.isTrue(completions.every((publication) => publication.replay === false));
    }),
  );

  it.effect("does not alert again when a completed thread is settled then reopened", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const completedAt = DateTime.makeUnsafe("1970-01-01T00:00:01.000Z");
      const completed = shell({
        status: "completed",
        latestRunCompletedAt: completedAt,
        lastVisitedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
      });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.replay, false);
      yield* Ref.set(currentShell, { ...completed, settledOverride: "settled" });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state, null);
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "completed");
      assert.equal(publications.at(-1)?.replay, true);
      const nextCompletedAt = yield* DateTime.now;
      yield* Ref.set(currentShell, shell({ ...completed, latestRunCompletedAt: nextCompletedAt }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.replay, false);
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

  it.effect("still publishes a completion when the thread settles during the hold", () =>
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
        ["running", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", null],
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

  it.effect("reopens an old completion silently after publishing its thread's tombstone", () =>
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
        publications.map((publication) => [publication.state?.phase ?? null, publication.replay]),
        [
          [null, false],
          ["completed", true],
        ],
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

  it.effect("alerts a completion settled during its hold after an earlier tombstone", () =>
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
        [null, "completed", null],
      );
    }),
  );

  it.effect("retries a failed completion even after the thread settles", () =>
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
        ["running", "completed", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state ?? null, null);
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
      let rateLimited = false;
      const { relay, currentShell, publications } = yield* makeTestRelay({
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
      const completed = (id: string, at: DateTime.Utc) =>
        shell({
          status: "completed",
          latestRunId: RunId.make(id),
          latestRunCompletedAt: at,
          updatedAt: at,
        });
      const first = DateTime.makeUnsafe(NOW);
      yield* Ref.set(currentShell, completed("first", first));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[0]?.state?.phase, "completed");

      rateLimited = true;
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("next") }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);

      // The relay never saw the next run start. Its completion still needs to reach the relay.
      rateLimited = false;
      yield* TestClock.adjust("30 seconds");
      const next = DateTime.add(first, { seconds: 35 });
      yield* Ref.set(currentShell, completed("next", next));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);

      yield* TestClock.adjust("30 seconds");
      yield* relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.include(publications[2]?.state, {
        phase: "completed",
        updatedAt: DateTime.formatIso(next),
      });
    }),
  );
});

it.effect("sends a deleted thread's failed removal after a restart", () =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedConfigContext = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3code-agent-awareness-restart-test-",
      }).pipe(Layer.provide(NodeServices.layer)),
    );
    const sharedSecrets = yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(Layer.succeedContext(sharedConfigContext)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    yield* sharedSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* sharedSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
    // The first server's scope closes like a process exit, dropping its timers.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = false;
        yield* Ref.set(before.currentShell, null);
        yield* before.relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.deepEqual(
          before.publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );
      }),
    );

    relayReachable = true;
    const after = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(after.currentShell, null);
    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    assert.deepEqual(
      after.publications.map((publication) => publication.state),
      [null],
    );

    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, null);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  }),
);

const runTerminalRestartCase = (phase: "completed" | "failed") =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedConfigContext = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), {
        prefix: `t3code-agent-awareness-${phase}-restart-test-`,
      }).pipe(Layer.provide(NodeServices.layer)),
    );
    const sharedSecrets = yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(Layer.succeedContext(sharedConfigContext)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    yield* sharedSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* sharedSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
    const completedAt = yield* DateTime.now;
    const terminalShell = shell({
      status: phase,
      latestRunId: RunId.make("run-1"),
      latestRunCompletedAt: completedAt,
      updatedAt: completedAt,
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = false;
        yield* Ref.set(before.currentShell, terminalShell);
        yield* before.relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.equal(before.publications[0]?.state?.phase, "running");
        assert.equal(before.publications.at(-1)?.state?.phase, phase);
      }),
    );

    // Ensure the restarted relay initializes with startedAt > completedAt so startup
    // cannot rely on terminalWorkSinceStart and must reconcile from persisted state.
    yield* TestClock.adjust("1 second");
    relayReachable = true;
    const after = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(after.currentShell, terminalShell);
    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    assert.deepEqual(
      after.publications.map((publication) => publication.state?.phase ?? null),
      [phase],
    );

    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, terminalShell);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  });

it.effect("sends an unconfirmed completed update after a restart", () =>
  runTerminalRestartCase("completed"),
);

it.effect("sends an unconfirmed failed update after a restart", () =>
  runTerminalRestartCase("failed"),
);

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
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 2);

    const readsBeforeIdle = secretReads.length;
    // Stay under the heartbeat interval: a running thread is re-published every few minutes.
    yield* TestClock.adjust("3 minutes");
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
