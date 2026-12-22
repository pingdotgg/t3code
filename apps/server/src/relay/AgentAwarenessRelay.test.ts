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
  type OrchestrationV2TurnItem,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HttpClientError from "effect/http/HttpClientError";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
    readonly respond?: (attempt: number, url: string) => Response | Promise<Response>;
    readonly relayUrl?: string;
    readonly failSecretRead?: (name: string) => boolean;
    readonly linked?: boolean;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly catchUpThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly failTransport?: () => boolean;
    readonly sharedSecrets?: ServerSecretStore.ServerSecretStore["Service"];
  } = {},
) {
  const values = new Map<string, Uint8Array>(
    options.linked === false
      ? []
      : [
          [PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true")],
          [
            RELAY_URL_SECRET,
            new TextEncoder().encode(options.relayUrl ?? "https://relay.example.test"),
          ],
          [
            RELAY_ISSUER_SECRET,
            new TextEncoder().encode(options.relayUrl ?? "https://relay.example.test"),
          ],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")],
        ],
  );
  const baseSecrets =
    options.sharedSecrets ??
    ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.succeed(Option.fromUndefinedOr(values.get(name))),
      create: (name, value) => Effect.sync(() => void values.set(name, value)),
      set: (name, value) => Effect.sync(() => void values.set(name, value)),
      remove: (name) => Effect.sync(() => void values.delete(name)),
      getOrCreateRandom: () => Effect.die("Unexpected random secret"),
    });
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    ...baseSecrets,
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
        return baseSecrets.get(name);
      }),
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads: AgentAwarenessRelay.AgentAwarenessSource["threads"] = {
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return { threads: options.catchUpThreads ?? [] };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
    listActiveShellIndex: () => Effect.succeed([]),
    streamDomainEvents: options.domainEvents ?? Stream.empty,
  };
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly state: RelayAgentActivityState | null;
    readonly protocol: "wake" | "legacy";
  }> = [];
  const httpAttempts = { count: 0 };
  let loadDetails: AgentAwarenessRelay.AgentAwarenessRelay["Service"]["readActivity"];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      httpAttempts.count += 1;
      if (options.failTransport?.()) {
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "getaddrinfo EAI_AGAIN",
          }),
        });
      }
      if (request.body._tag !== "Uint8Array")
        return yield* Effect.die("Expected a serialized wake");
      const payload = JSON.parse(new TextDecoder().decode(request.body.body));
      const legacy =
        new URL(request.url).pathname !== "/v1/environments/relay-environment/agent-activity/wake";
      assert.sameMembers(Object.keys(payload), legacy ? ["state", "proof"] : ["proof"]);
      const [header, claims] = payload.proof.split(".");
      assert.equal(
        JSON.parse(Buffer.from(header, "base64url").toString()).typ,
        legacy ? "t3-env-activity+jwt" : "t3-env-activity-wake+jwt",
      );
      const decodedClaims = JSON.parse(Buffer.from(claims, "base64url").toString());
      assert.sameMembers(Object.keys(decodedClaims), [
        "iss",
        "aud",
        "sub",
        "jti",
        "iat",
        "exp",
        "environmentId",
        ...(legacy ? ["threadId", "state"] : []),
      ]);
      if (legacy) {
        assert.equal(
          new URL(request.url).pathname,
          `/v1/environments/relay-environment/threads/${decodedClaims.threadId}/agent-activity`,
        );
        if (payload.state !== null) assert.equal(decodedClaims.threadId, payload.state.threadId);
        assert.deepEqual(decodedClaims.state, payload.state);
        if (payload.state !== null) {
          assert.sameMembers(Object.keys(payload.state), [
            "environmentId",
            "threadId",
            "projectTitle",
            "threadTitle",
            "modelTitle",
            "phase",
            "headline",
            "updatedAt",
            "deepLink",
          ]);
        }
      }
      const states = yield* loadDetails().pipe(Effect.orDie);
      publications.push({
        url: request.url,
        authorization: request.headers.authorization ?? null,
        state: legacy
          ? payload.state
          : (states.find((state) => state.threadId === THREAD_ID) ?? null),
        protocol: legacy ? "legacy" : "wake",
      });
      const reply =
        options.respond?.(publications.length, request.url) ??
        Response.json({ ok: true, deliveries: [] });
      const response = reply instanceof Promise ? yield* Effect.promise(() => reply) : reply;
      return HttpClientResponse.fromWeb(request, response);
    }),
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
  const relay = yield* AgentAwarenessRelay.makeWithSource({ threads, projects }).pipe(
    Effect.provide(EnvironmentKeys.layer),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("relay-environment")),
    }),
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provide(NodeCrypto.layer),
  );
  loadDetails = relay.readActivity;
  return {
    relay,
    secrets,
    secretReads,
    currentShell,
    currentProject,
    shellReads,
    publications,
    httpAttempts,
    catchUp,
  };
});

describe("AgentAwarenessRelay", () => {
  it.effect(
    "reads private details from projections before the first wake and expires old completions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const recent = shell({ id: SECOND_THREAD_ID, status: "completed" });
        const parent = shell({ title: "confidential ".repeat(32) });
        const archived = shell({
          id: ThreadId.make("archived"),
          archivedAt: DateTime.makeUnsafe(NOW),
        });
        const child = waitingChild();
        const { relay, publications, secrets } = yield* makeTestRelay({
          catchUpThreads: [parent, recent, child, archived],
          readShell: (id) => Effect.succeed(id === CHILD_THREAD_ID ? child : parent),
        });
        const initial = yield* relay.readActivity();
        assert.deepEqual(
          initial.map(({ threadId, phase }) => [threadId, phase]),
          [
            [THREAD_ID, "waiting_for_approval"],
            [SECOND_THREAD_ID, "completed"],
          ],
        );
        assert.isAtMost(initial[0]!.threadTitle.length, 120);
        yield* TestClock.adjust("16 minutes");
        assert.deepEqual(
          (yield* relay.readActivity()).map((row) => row.threadId),
          [THREAD_ID],
        );
        yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
        assert.deepEqual(yield* relay.readActivity(), []);
        assert.deepEqual(publications, []);

        const busy = yield* makeTestRelay({
          catchUpThreads: [
            ...Array.from({ length: 40 }, (_, index) =>
              shell({ id: ThreadId.make("active-" + index) }),
            ),
            parent,
            child,
          ],
          readShell: (id) => Effect.succeed(id === CHILD_THREAD_ID ? child : parent),
        });
        const limited = yield* busy.relay.readActivity();
        assert.lengthOf(limited, 32);
        assert.equal(limited[0]!.threadId, THREAD_ID);
        assert.deepEqual(busy.publications, []);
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

  it.effect(
    "wakes again when an uncertain delivery is followed by a return to the last confirmed state",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 2
              ? new Response(null, { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, shell({ title: "Intermediate" }));
        yield* relay.publishThread(THREAD_ID);
        yield* Ref.set(currentShell, shell());
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map(({ state }) => state?.threadTitle),
          ["Thread", "Intermediate", "Thread"],
        );
      }),
  );

  it.effect("keeps a failed publish's backoff while stream events keep arriving", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
        respond: (attempt) =>
          attempt === 1
            ? new Response("unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      let emitted = 0;
      const emit = (title: string) =>
        Effect.gen(function* () {
          emitted += 1;
          yield* Ref.set(currentShell, shell({ title }));
          yield* Queue.offer(events, {
            id: EventId.make(`event:publish-backoff:${emitted}`),
            type: "thread.created",
            threadId: THREAD_ID,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: THREAD_ID,
              projectId: PROJECT_ID,
              title,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "test-model",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                rootThreadId: THREAD_ID,
                parentThreadId: null,
                relationshipToParent: null,
              },
              forkedFrom: null,
              createdAt: DateTime.makeUnsafe(NOW),
              updatedAt: DateTime.makeUnsafe(NOW),
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
          yield* Queue.take(pulls);
          yield* relay.drain;
        });

      yield* emit("First");
      assert.equal(publications.length, 1);
      // The first attempt failed, so a one-second backoff now waits to republish.
      yield* TestClock.adjust("100 millis");
      yield* emit("Second");
      yield* emit("Third");
      assert.equal(publications.length, 1);

      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Third");
    }),
  );

  it.effect(
    "cools the endpoint down after a transport failure instead of retrying every thread",
    () =>
      Effect.gen(function* () {
        let offline = true;
        const { relay, publications, httpAttempts } = yield* makeTestRelay({
          readShell: (threadId) => Effect.succeed(shell({ id: threadId })),
          failTransport: () => offline,
        });
        yield* relay.publishThread(THREAD_ID);
        assert.equal(httpAttempts.count, 1);

        // Cooldown skips the second thread's attempt, but its retry still lands once it expires.
        yield* relay.publishThread(SECOND_THREAD_ID);
        assert.equal(httpAttempts.count, 1);
        assert.equal(publications.length, 0);

        offline = false;
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(httpAttempts.count, 1);

        yield* TestClock.adjust("4 seconds");
        yield* relay.drain;
        assert.isAtLeast(httpAttempts.count, 2);
        assert.equal(publications.length, 2);
      }),
  );

  it.effect("does not send a tombstone for a deleted subagent", () =>
    Effect.gen(function* () {
      const childShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(
        waitingChild({ pendingRuntimeRequest: null }),
      );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          threadId === CHILD_THREAD_ID ? Ref.get(childShell) : Effect.succeed(shell()),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 0);

      yield* Ref.set(childShell, null);
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 0);
    }),
  );

  it.effect("deduplicates state and republishes title changes", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const { relay, currentShell, publications } = yield* makeTestRelay().pipe(
        Effect.withTracer(tracer),
      );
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
      const publishSpans = spans.filter(
        (span) => span.name === "AgentAwarenessRelay.publishThread",
      );
      assert.equal(publishSpans.length, 3);
      assert.isTrue(
        publishSpans.every((span) =>
          Object.entries(routineSpan).every(([key, value]) => span.attributes.get(key) === value),
        ),
      );
      assert.isEmpty(spans.filter((span) => span.name === "publishThreadUnsafe"));
    }),
  );

  it.effect(
    "marks wake and publish proof signing spans routine without marking direct EnvironmentSigningKey.sign calls",
    () =>
      Effect.gen(function* () {
        const spans: Array<Tracer.NativeSpan> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const { relay, secrets } = yield* makeTestRelay({
          relayUrl: "https://relay.t3.codes",
          respond: (_attempt, url) =>
            url.endsWith("/wake")
              ? new Response(null, { status: 404 })
              : Response.json({ ok: true, deliveries: [] }),
        }).pipe(Effect.withTracer(tracer));

        spans.length = 0;
        yield* relay.publishThread(THREAD_ID);

        for (const name of [
          "AgentAwarenessRelay.makeWakeProof",
          "AgentAwarenessRelay.makePublishProof",
          "EnvironmentSigningKey.sign",
          "relayJwt.sign",
        ] as const) {
          const matching = spans.filter((span) => span.name === name);
          assert.isNotEmpty(matching, `expected ${name} spans`);
          assert.isTrue(
            matching.every((span) => span.attributes.get("t3.trace.routine") === true),
            `expected ${name} spans to have t3.trace.routine === true`,
          );
        }

        spans.length = 0;
        yield* Effect.gen(function* () {
          const signingKey = yield* EnvironmentKeys.EnvironmentSigningKey;
          return yield* signingKey.sign({
            typ: "t3-env-link+jwt",
            payload: { sub: "direct" },
          });
        }).pipe(
          Effect.provide(EnvironmentKeys.layer),
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
          Effect.provide(NodeCrypto.layer),
          Effect.withTracer(tracer),
        );

        const directSignSpans = spans.filter(
          (span) => span.name === "EnvironmentSigningKey.sign" || span.name === "relayJwt.sign",
        );
        assert.sameMembers(
          directSignSpans.map((span) => span.name),
          ["EnvironmentSigningKey.sign", "relayJwt.sign"],
        );
        assert.isTrue(
          directSignSpans.every((span) => !span.attributes.has("t3.trace.routine")),
          "expected direct signing spans to omit t3.trace.routine",
        );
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

  it.effect("publishes a tombstone when a completed thread is settled through a domain event", () =>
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
      const terminal = shell({ status: "completed" });
      yield* Ref.set(currentShell, terminal);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[1]?.state?.phase, "completed");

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

  it.effect(
    "falls back to signed metadata only for the official relay and clears finished rows",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const { relay, currentShell, publications } = yield* makeTestRelay({
          relayUrl: "https://relay.t3.codes/",
          respond: (_attempt, url) =>
            url.endsWith("/wake")
              ? new Response(null, { status: 404 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.publishThread(THREAD_ID);
        assert.deepEqual(
          publications.map((p) => p.protocol),
          ["wake", "legacy"],
        );
        assert.include(publications[1]?.state, {
          projectTitle: "Project",
          threadTitle: "Thread",
          modelTitle: "test-model",
          phase: "running",
        });
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);

        yield* Ref.set(currentShell, shell({ title: "Updated title" }));
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[2]?.protocol, "legacy");
        assert.equal(publications[2]?.state?.threadTitle, "Updated title");

        yield* Ref.set(
          currentShell,
          shell({ status: "completed", latestRunCompletedAt: DateTime.makeUnsafe(NOW) }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications[3]?.state?.phase, "completed");
        assert.notProperty(publications[3]?.state, "detail");
        assert.equal((yield* relay.readActivity())[0]?.detail, "Review the completed task.");

        yield* Ref.set(currentShell, null);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications[4]?.protocol, "legacy");
        assert.equal(publications[4]?.state, null);
      }),
  );

  it.effect("retries a failed compatibility publication without probing wake again", () =>
    Effect.gen(function* () {
      const { relay, publications } = yield* makeTestRelay({
        relayUrl: "https://relay.t3.codes",
        respond: (attempt, url) =>
          url.endsWith("/wake")
            ? new Response(null, { status: 404 })
            : attempt === 2
              ? new Response(null, { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake", "legacy"],
      );
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake", "legacy", "legacy"],
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
    }),
  );

  it.effect("preserves other threads' compatibility retries across hourly wake probes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
      let recovered = false;
      const { relay, publications } = yield* makeTestRelay({
        relayUrl: "https://relay.t3.codes",
        readShell: (threadId) => Effect.succeed(shell({ id: threadId })),
        respond: (_attempt, url) =>
          url.endsWith("/wake")
            ? new Response(null, { status: 404 })
            : url.includes(`/threads/${SECOND_THREAD_ID}/`) && !recovered
              ? new Response(null, { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* relay.publishThread(SECOND_THREAD_ID);
      yield* TestClock.adjust("60 minutes");
      yield* relay.drain;
      assert.equal(publications.filter((p) => p.protocol === "wake").length, 2);
      const failedAttempts = publications.filter(
        (p) => p.state?.threadId === SECOND_THREAD_ID,
      ).length;
      assert.isAbove(failedAttempts, 0);

      recovered = true;
      yield* TestClock.adjust("2 minutes");
      yield* relay.drain;
      assert.equal(
        publications.filter((p) => p.state?.threadId === SECOND_THREAD_ID).length,
        failedAttempts + 1,
      );
      yield* TestClock.adjust("2 minutes");
      yield* relay.drain;
      assert.equal(
        publications.filter((p) => p.state?.threadId === SECOND_THREAD_ID).length,
        failedAttempts + 1,
      );
    }),
  );

  it.effect("keeps custom relays wake-only after using official relay compatibility", () =>
    Effect.gen(function* () {
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        relayUrl: "https://relay.t3.codes",
        respond: (_attempt, url) =>
          url.startsWith("https://relay.t3.codes/")
            ? new Response(null, { status: 404 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* secrets.set(
        RELAY_URL_SECRET,
        new TextEncoder().encode("https://private.example.test"),
      );
      yield* secrets.set(
        RELAY_ISSUER_SECRET,
        new TextEncoder().encode("https://private.example.test"),
      );
      yield* Ref.set(currentShell, shell({ title: "Private project activity" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.at(-1)?.protocol, "wake");
      assert.isTrue(publications.at(-1)?.url.startsWith("https://private.example.test/") ?? false);
    }),
  );

  it.effect("returns to encrypted wake delivery when the official relay gains support", () =>
    Effect.gen(function* () {
      let supported = false;
      const { relay, currentShell, publications } = yield* makeTestRelay({
        relayUrl: "https://relay.t3.codes",
        respond: (_attempt, url) =>
          url.endsWith("/wake") && !supported
            ? new Response(null, { status: 404 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake", "legacy"],
      );
      supported = true;
      yield* TestClock.adjust("60 minutes");
      yield* relay.drain;
      yield* Ref.set(currentShell, shell({ title: "Encrypted again" }));
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake", "legacy", "wake", "wake"],
      );
    }),
  );

  it.effect(
    "backs off repeated official relay wake 404 probes and suppresses duplicate failed HTTP spans",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.makeUnsafe(NOW).epochMilliseconds);
        const endedWakeSpans: Array<string> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              if (span.name.includes("agent-activity/wake") && exit._tag === "Failure") {
                endedWakeSpans.push(span.name);
              }
            };
            return span;
          },
        });
        yield* Effect.gen(function* () {
          const { relay, publications } = yield* makeTestRelay({
            relayUrl: "https://relay.t3.codes",
            respond: (_attempt, url) =>
              url.endsWith("/wake")
                ? new Response(null, { status: 404 })
                : Response.json({ ok: true, deliveries: [] }),
          });
          yield* relay.publishThread(THREAD_ID);
          assert.equal(publications.filter((p) => p.protocol === "wake").length, 1);
          assert.equal(endedWakeSpans.length, 1);

          // First re-probe happens after 60 minutes, without emitting another failed HTTP span.
          yield* TestClock.adjust("60 minutes");
          yield* relay.drain;
          assert.equal(publications.filter((p) => p.protocol === "wake").length, 2);
          assert.equal(endedWakeSpans.length, 1);

          // Second cooldown doubles to 120 minutes, so 60 minutes later does not probe again.
          yield* TestClock.adjust("60 minutes");
          yield* relay.drain;
          assert.equal(publications.filter((p) => p.protocol === "wake").length, 2);

          yield* TestClock.adjust("60 minutes");
          yield* relay.drain;
          assert.equal(publications.filter((p) => p.protocol === "wake").length, 3);
          assert.equal(endedWakeSpans.length, 1);
        }).pipe(Effect.withTracer(tracer));
      }),
  );

  it.effect.each([
    { relayUrl: "https://relay.t3.codes", status: 401 },
    { relayUrl: "https://relay.t3.codes", status: 403 },
    { relayUrl: "https://relay.t3.codes", status: 410 },
    { relayUrl: "https://relay.t3.codes", status: 500 },
    { relayUrl: "https://relay.t3.codes.example.test", status: 404 },
    { relayUrl: "https://private.example.test", status: 404 },
  ])("never sends metadata to $relayUrl after wake status $status", ({ relayUrl, status }) =>
    Effect.gen(function* () {
      const { relay, publications } = yield* makeTestRelay({
        relayUrl,
        respond: () => new Response(null, { status }),
      });
      yield* relay.publishThread(THREAD_ID);
      assert.deepEqual(
        publications.map((p) => p.protocol),
        ["wake"],
      );
    }),
  );

  it.effect(
    "pauses relay wake retries on 404 while keeping readActivity fresh and probes again after cooldown",
    () =>
      Effect.gen(function* () {
        let supported = false;
        const { relay, currentShell, publications } = yield* makeTestRelay({
          respond: () =>
            supported
              ? Response.json({ ok: true, deliveries: [] })
              : new Response("Not Found", { status: 404 }),
        });

        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        // Should NOT retry every second/minute on permanent 404.
        yield* TestClock.adjust("10 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        // Subsequent state changes still update readActivity locally without hitting the relay during cooldown.
        const completedAt = yield* DateTime.now;
        yield* Ref.set(
          currentShell,
          shell({ status: "completed", latestRunCompletedAt: completedAt }),
        );
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.length, 1);
        const activity = yield* relay.readActivity();
        assert.equal(activity[0]?.phase, "completed");

        // Once the 1-hour cooldown elapses and the endpoint becomes available, publishing resumes.
        supported = true;
        yield* TestClock.adjust("60 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);
      }),
  );

  it.effect(
    "reprobes after unsupported wake cooldown even if wall clock rolls back or timer wakes early",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let wallOffsetMs = 0;
        let wakeEarlyByMs = 0;
        const wrappedClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + wallOffsetMs,
          currentTimeMillis: Effect.sync(() => baseClock.currentTimeMillisUnsafe() + wallOffsetMs),
          currentTimeNanosUnsafe: () =>
            baseClock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
          currentTimeNanos: Effect.sync(
            () => baseClock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
          ),
          monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: baseClock.monotonicTimeNanos,
          sleep: (duration) => {
            const ms = Duration.toMillis(duration);
            const adjusted =
              wakeEarlyByMs > 0 && ms >= 60 * 60_000
                ? Duration.millis(Math.max(1, ms - wakeEarlyByMs))
                : duration;
            return baseClock.sleep(adjusted);
          },
        };

        let status = 404;
        const { relay, publications } = yield* makeTestRelay({
          respond: () =>
            status === 200
              ? Response.json({ ok: true, deliveries: [] })
              : new Response("Not Found", { status }),
        }).pipe(Effect.provideService(Clock.Clock, wrappedClock));

        // 1. Wall clock jumps backward by 2 hours during cooldown; monotonic clock + timer still probe.
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);
        wallOffsetMs = -2 * 60 * 60_000;
        wakeEarlyByMs = 1;
        yield* TestClock.adjust("60 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 2);

        // 2. Second 404 scheduled a backed-off cooldown timer that wakes 1ms early; probe must not be swallowed.
        wallOffsetMs = 0;
        status = 200;
        yield* TestClock.adjust(Duration.millis(2 * 60 * 60_000 - 1));
        yield* relay.drain;
        assert.equal(publications.length, 3);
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

  it.effect("keeps the rate-limit pause when its timer wakes early, then publishes once", () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock;
      const sleepCalls: number[] = [];
      const wrappedClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
        currentTimeMillis: baseClock.currentTimeMillis,
        currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
        currentTimeNanos: baseClock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: baseClock.monotonicTimeNanos,
        // The 60 s pause sleep wakes 1 ms before the retry-after deadline, like Node timers can.
        // This applies to every long sleep, so the first pause timer scheduled by the initial
        // publishThread already wakes early and exercises the guard's continuation sleep.
        sleep: (duration) => {
          const ms = Duration.toMillis(duration);
          sleepCalls.push(ms);
          const adjusted = ms >= 60_000 ? Duration.millis(Math.max(1, ms - 1)) : duration;
          return baseClock.sleep(adjusted);
        },
      };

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
      }).pipe(Effect.provideService(Clock.Clock, wrappedClock));

      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);

      // The timer wakes 1 ms before the deadline: the pause must hold and publish nothing yet,
      // and the guard must already have slept again for the remaining millisecond.
      rateLimited = false;
      yield* TestClock.adjust(Duration.millis(60_000 - 1));
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.include(sleepCalls, 60_000);
      assert.include(sleepCalls, 1);

      // The last millisecond passes: the guard publishes exactly once.
      yield* TestClock.adjust(Duration.millis(1));
      yield* relay.drain;
      assert.equal(publications.length, 2);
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

it.effect.each([
  { removal: "rate limited", status: 429 },
  { removal: "failed", status: 503 },
  { removal: "unconfirmed", status: null },
] as const)("does not send an unlinked link's $removal removal to the next link", ({ status }) =>
  Effect.gen(function* () {
    let relayAccepts = true;
    const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
      respond: () =>
        relayAccepts
          ? Response.json({ ok: true, deliveries: [] })
          : status === 429
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status },
              )
            : new Response("unavailable", { status: 503 }),
    });
    yield* relay.publishThread(THREAD_ID);
    relayAccepts = false;
    yield* Ref.set(currentShell, null);
    yield* relay.publishThread(THREAD_ID);
    if (status !== null) {
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
    }
    assert.deepEqual(
      publications.map((publication) => publication.state?.phase ?? null),
      status === null ? ["running"] : ["running", null],
    );

    yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
    yield* relay.forgetLink;
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    relayAccepts = true;
    yield* relay.start();
    // Past the catch-up, the rate limit, every retry delay and the confirmation that follows.
    for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
      yield* TestClock.adjust(step);
      yield* relay.drain;
    }
    assert.equal(publications.length, status === null ? 1 : 2);
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
  }),
);

it.effect.each([429, 503] as const)(
  "forgets the link without waiting for a publish the relay answers later with %i",
  (status) =>
    Effect.gen(function* () {
      let answer = (_response: Response) => {};
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) => {
          if (attempt !== 2) return Response.json({ ok: true, deliveries: [] });
          reached();
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        },
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, null);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(() => held);

      yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
      yield* relay.forgetLink;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      answer(
        status === 429
          ? Response.json(
              {
                _tag: "RelayAgentActivityPublishRateLimitedError",
                code: "agent_activity_publish_rate_limited",
                retryAfterSeconds: 60,
                traceId: "trace",
              },
              { status },
            )
          : new Response("unavailable", { status }),
      );
      yield* relay.drain;
      yield* relay.start();
      for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
        yield* TestClock.adjust(step);
        yield* relay.drain;
      }
      assert.equal(publications.length, 2);
      assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    }),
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
