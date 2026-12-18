import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  UsageLimitSourceId,
  type OrchestrationV2PlanArtifact,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:ingest-plan");
const instanceId = ProviderInstanceId.make("acp");
const originRunId = RunId.make("run:ingest-plan:origin");
const laterRunId = RunId.make("run:ingest-plan:later");

const plan: OrchestrationV2PlanArtifact = {
  id: PlanId.make("plan:ingest-plan"),
  threadId,
  runId: originRunId,
  nodeId: NodeId.make("node:ingest-plan"),
  status: "active",
  kind: "todo_list",
  steps: [{ id: "1", text: "Count to three", status: "running" }],
};

const makeLayer = (
  instances: Layer.Layer<ProviderInstanceRegistry.ProviderInstanceRegistry> = ProviderInstanceRegistry.layerEmpty,
) => {
  const database = SqlitePersistence.layerMemory;
  const stores = Layer.merge(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provide(database));
  const git = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingest-plan-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderEventIngestor.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database))),
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        instances,
      ).pipe(Layer.provideMerge(git)),
    ),
  );
};

const reportedBy = (runId: RunId) =>
  Effect.gen(function* () {
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const [event] = yield* ingestor.normalize({
      providerSessionId: ProviderSessionId.make("provider-session:ingest-plan"),
      providerInstanceId: instanceId,
      threadId,
      runId,
      event: { type: "plan.updated", driver: ProviderDriverKind.make("acp"), plan },
    });
    assert(event?.type === "plan.updated" && event.payload.kind === "todo_list");
    assert.equal(event.payload.runId, originRunId);
    return event.payload.reportedByRunId;
  });

const createThread = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:ingest-plan"),
          title: "Plan",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
    ],
  });
});

describe("ProviderEventIngestor plan updates", () => {
  it.effect("records the run that reported each todo list update", () =>
    Effect.gen(function* () {
      yield* createThread;
      assert.equal(yield* reportedBy(laterRunId), laterRunId);
      assert.equal(yield* reportedBy(originRunId), originRunId);
    }).pipe(Effect.provide(makeLayer())),
  );
});

describe("ProviderEventIngestor hub usage limits", () => {
  const hubOrigin = "http://127.0.0.1:8317";
  const resetAt = "2033-05-19T07:20:00.000Z";
  const driver = ProviderDriverKind.make("codex");

  // An instance whose requests go to a CLIProxyAPI hub, as its provider probe reports it.
  const layerHubInstance = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (registry) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...registry,
        getInstance: () =>
          Effect.succeed({
            snapshot: {
              getSnapshot: Effect.succeed({
                auth: { status: "authenticated", type: "apiKey", endpoint: hubOrigin },
              }),
            },
          } as unknown as ProviderInstance),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

  const layerHub = (origin: string, usedPercent: number, unread: boolean) => {
    const checkedAt = "2026-12-18T00:00:00.000Z";
    const hubs = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "hub",
        origin,
        checkedAt,
        accounts: [
          {
            id: "codex.json",
            driver,
            usageLimits: {
              checkedAt,
              windows: [
                {
                  id: "five_hour",
                  kind: "session" as const,
                  label: "5h",
                  usedPercent,
                  resetsAt: resetAt,
                },
              ],
            },
          },
        ],
      },
    ];
    return UsageLimitSources.layerResetFallback.pipe(
      Layer.provide(
        Layer.succeed(
          UsageLimitSources.UsageLimitSources,
          UsageLimitSources.UsageLimitSources.of({
            current: Effect.succeed(hubs),
            refresh: Effect.succeed(unread ? undefined : hubs),
            streamChanges: Stream.empty,
            consumeResetCredit: () => Effect.die("unused"),
          }),
        ),
      ),
    );
  };

  // regression: #59429 a hub's stalled 429 is a usage limit, but #54372 only with fresh proof
  it.effect.each([
    {
      name: "429 from a spent hub",
      rateLimited: true,
      origin: hubOrigin,
      used: 100,
      limited: true,
    },
    { name: "429 from a hub with room", rateLimited: true, origin: hubOrigin, used: 99 },
    { name: "429 from another host", rateLimited: true, origin: "http://other:8317", used: 100 },
    {
      name: "429 whose model cannot be read",
      rateLimited: true,
      origin: hubOrigin,
      used: 100,
      noThread: true,
    },
    { name: "other failure on a spent hub", origin: hubOrigin, used: 100 },
    {
      name: "429 from a spent hub that cannot be read again",
      rateLimited: true,
      origin: hubOrigin,
      used: 100,
      unread: true,
    },
    {
      name: "usage limit from a spent hub that cannot be read again",
      class: "usage_limit" as const,
      rateLimited: true,
      origin: hubOrigin,
      used: 100,
      unread: true,
      limited: true,
    },
  ])("classifies a failed turn by its hub's pool ($name)", (testCase) =>
    Effect.gen(function* () {
      if (!testCase.noThread) yield* createThread;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const events = yield* ingestor.normalize({
        providerSessionId: ProviderSessionId.make("provider-session:hub-limit"),
        providerInstanceId: instanceId,
        threadId,
        runId: originRunId,
        event: {
          type: "turn.terminal",
          driver,
          providerThreadId: ProviderThreadId.make("provider-thread:hub-limit"),
          providerTurnId: ProviderTurnId.make("provider-turn:hub-limit"),
          runOrdinal: 1,
          failureItemOrdinal: 1,
          status: "failed",
          ...(testCase.rateLimited ? { rateLimited: true } : {}),
          failure: {
            class: testCase.class ?? "provider_error",
            code: "responseStreamDisconnected",
            message: "exceeded retry limit, last status: 429 Too Many Requests",
            retryable: false,
          },
          threadDisposition: "reusable",
        },
      });
      const failures = events.flatMap((event) =>
        event.type === "turn-item.updated" && event.payload.type === "error"
          ? [event.payload.failure]
          : [],
      );
      assert.deepEqual(
        failures.map((failure) => [failure.class, failure.resetAt]),
        [testCase.limited ? ["usage_limit", resetAt] : ["provider_error", undefined]],
      );
    }).pipe(
      Effect.provide(
        makeLayer(layerHubInstance).pipe(
          Layer.provide(layerHub(testCase.origin, testCase.used, testCase.unread === true)),
        ),
      ),
    ),
  );
});
