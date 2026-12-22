import { expect, it } from "@effect/vitest";
import {
  DreamRunId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as LearningRecall from "../../../learning/LearningRecall.ts";
import * as LearningStore from "../../../learning/LearningStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as LearningHandlers from "./handlers.ts";
import { LearningToolkit } from "./tools.ts";

const layerBase = McpToolAccessTestkit.liveThreadsLayer.pipe(
  Layer.provideMerge(LearningRecall.layer),
  Layer.provideMerge(LearningStore.layer),
  Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ name: "learning-toolkit" })),
);
const layer = McpToolAccess.HandlersLayer.layer(LearningHandlers.layer).pipe(
  Layer.provideMerge(layerBase),
);

const windowEnd = "2026-01-01T00:00:00.000Z";

it.effect("shows an agent where a learning came from, and never one the user disabled", () =>
  Effect.gen(function* () {
    const store = yield* LearningStore.LearningStore;
    const applied = yield* store.applyRun({
      id: DreamRunId.make("run-1"),
      trigger: "manual",
      windowStart: windowEnd,
      windowEnd,
      startedAt: windowEnd,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
      threadCount: 1,
      estimatedInputTokens: 1,
      rejectedCount: 0,
      clippedCount: 0,
      skippedThreadCount: 0,
      operations: [
        {
          type: "create",
          kind: "pitfall",
          text: { situation: "Seeding the database", guidance: "Copy it", reason: "It locks" },
          projectId: ProjectId.make("project-gone"),
          evidence: [
            {
              threadId: ThreadId.make("thread-old"),
              sourceKind: "command",
              sourceId: "item-1",
              quote: "database is locked",
              observedAt: windowEnd,
            },
          ],
          supersedes: null,
        },
      ],
    });
    const id = applied.changes[0]!.learningId;

    const toolkit = yield* LearningToolkit;
    const call = <Name extends keyof typeof LearningToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment-1"),
          requestNamespace: "session-1",
          thread: {
            threadId: ThreadId.make("thread-1"),
            providerSessionId: "session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
          dreaming: true,
        }),
      );

    expect(yield* call("t3_learning_search", { query: "database" })).toEqual({
      learnings: [
        {
          kind: "pitfall",
          situation: "Seeding the database",
          guidance: "Copy it",
          reason: "It locks",
          // Its project is gone, so the id is all that names it.
          project: "project-gone",
          thread: "<t3-thread://v2/environment-1/thread-old>",
        },
      ],
    });
    expect((yield* store.get(id)).lastDeliveredAt).not.toBeNull();

    yield* store.setStatus({ id, status: "disabled" });
    expect(yield* call("t3_learning_search", { query: "database" })).toEqual({ learnings: [] });
  }).pipe(Effect.provide(layer)),
);
