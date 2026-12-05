import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@l3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  AgentPushNotifier,
  COMPLETION_HOLD_MS,
  layer as notifierLayer,
  pushAlertKey,
} from "./AgentPushNotifier.ts";
import * as ExpoPushSender from "./ExpoPushSender.ts";
import { MobilePushDevices } from "./MobilePushDevices.ts";

const ENVIRONMENT_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_ID = RunId.make("run-1");
const COMPLETED_AT = "2026-09-04T12:00:00.000Z";

function thread(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: ProjectId.make("project-1"),
    title: "Fix login",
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
    status: "completed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: RUN_ID,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: DateTime.makeUnsafe(COMPLETED_AT),
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(COMPLETED_AT),
    updatedAt: DateTime.makeUnsafe(COMPLETED_AT),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const approval = thread({
  status: "running",
  latestRunCompletedAt: null,
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request-1"),
    kind: "command",
    createdAt: DateTime.makeUnsafe(COMPLETED_AT),
  },
});

function harness(options: {
  readonly tokens: ReadonlyArray<string>;
  readonly events?: Stream.Stream<OrchestrationV2DomainEvent>;
}) {
  let current = approval;
  let snapshotReads = 0;
  const requests: unknown[] = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as ReadonlyArray<unknown>)
          : [];
      requests.push(body);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ data: body.map(() => ({ status: "error", details: {} })) }),
      );
    }),
  );
  const testLayer = notifierLayer.pipe(
    Layer.provide(ExpoPushSender.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, http),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
        Layer.succeed(
          MobilePushDevices,
          MobilePushDevices.of({
            register: () => Effect.void,
            unregister: () => Effect.void,
            listTokens: Effect.succeed(options.tokens),
            removeTokens: () => Effect.void,
          }),
        ),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getAgentAwarenessSnapshot: () =>
            Effect.sync(() => {
              snapshotReads += 1;
              return { snapshotSequence: 0, threads: [current] };
            }),
          streamDomainEvents: options.events ?? Stream.empty,
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ title: "Web" } as Project),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
        }),
      ),
    ),
  );
  return {
    testLayer,
    requests,
    snapshotReads: () => snapshotReads,
    setThread: (next: OrchestrationV2ThreadShell) => {
      current = next;
    },
  };
}

describe("pushAlertKey", () => {
  it("keys a wait by its request and an outcome by its run", () => {
    expect(pushAlertKey(approval, { phase: "waiting_for_approval" })).toBe("wait:request-1");
    expect(pushAlertKey(thread(), { phase: "completed" })).toBe("completed:run-1");
    expect(pushAlertKey(thread(), { phase: "running" })).toBeNull();
    expect(pushAlertKey(thread(), null)).toBeNull();
  });
});

describe("AgentPushNotifier", () => {
  it.effect("sends one batched push for an approval, and none for the same request again", () => {
    return Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const { testLayer, requests } = harness({
        tokens: ["ExponentPushToken[a]", "ExponentPushToken[b]"],
        events: Stream.fromQueue(events),
      });
      yield* Effect.gen(function* () {
        const notifier = yield* AgentPushNotifier;
        yield* notifier.start();
        yield* Queue.offer(events, {
          type: "runtime-request.updated",
          threadId: THREAD_ID,
        } as OrchestrationV2DomainEvent);
        yield* notifier.notifyThread(THREAD_ID);
        yield* notifier.notifyThread(THREAD_ID);
      }).pipe(Effect.provide(testLayer));

      expect(requests).toEqual([
        ["ExponentPushToken[a]", "ExponentPushToken[b]"].map((to) => ({
          to,
          title: "Fix login",
          body: "Approval needed · Web",
          data: {
            deepLink: `/threads/${ENVIRONMENT_ID}/${THREAD_ID}`,
            environmentId: ENVIRONMENT_ID,
            threadId: THREAD_ID,
          },
          sound: "default",
          priority: "high",
          channelId: "agent-alerts",
        })),
      ]);
    }).pipe(Effect.scoped);
  });

  it.effect("makes no request and reads no thread when no device is registered", () => {
    const { testLayer, requests, snapshotReads } = harness({ tokens: [] });
    return Effect.gen(function* () {
      const notifier = yield* AgentPushNotifier;
      yield* notifier.notifyThread(THREAD_ID);
      expect(requests).toEqual([]);
      expect(snapshotReads()).toBe(0);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("alerts a completion once it holds, and only once per run", () => {
    const { testLayer, requests, setThread } = harness({ tokens: ["ExponentPushToken[a]"] });
    return Effect.gen(function* () {
      setThread(thread());
      const notifier = yield* AgentPushNotifier;
      yield* notifier.notifyThread(THREAD_ID);
      expect(requests).toEqual([]);

      yield* TestClock.adjust(COMPLETION_HOLD_MS);
      yield* notifier.notifyThread(THREAD_ID);
      yield* notifier.notifyThread(THREAD_ID);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject([{ body: "Agent finished · Web" }]);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("stays silent when the run continues before the hold ends", () => {
    const { testLayer, requests, setThread } = harness({ tokens: ["ExponentPushToken[a]"] });
    return Effect.gen(function* () {
      setThread(thread());
      const notifier = yield* AgentPushNotifier;
      yield* notifier.notifyThread(THREAD_ID);
      setThread(thread({ status: "running", latestRunCompletedAt: null }));
      yield* TestClock.adjust(COMPLETION_HOLD_MS);
      yield* notifier.notifyThread(THREAD_ID);
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });
});
