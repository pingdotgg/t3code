import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { NodeId, ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { commandSummaryRevision } from "@t3tools/shared/toolActivity";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { assert, describe, expect } from "vite-plus/test";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as CommandSummaryService from "./CommandSummaryService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const now = DateTime.makeUnsafe("2026-12-30T00:00:00Z");
const threadId = ThreadId.make("thread-1");
const projectId = ProjectId.make("project-1");
const runId = RunId.make("run-1");
const itemId = TurnItemId.make("item-cmd-1");
const reasoningItemId = TurnItemId.make("item-reason-1");

const threadModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.3",
  options: [{ id: "reasoningEffort", value: "xhigh" }],
};

const runModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.3-mini",
  options: [{ id: "reasoningEffort", value: "high" }],
};

function makeCommandItem(overrides?: {
  readonly description?: string;
  readonly input?: string;
}): OrchestrationV2TurnItem {
  return {
    id: itemId,
    threadId,
    runId,
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "command_execution",
    input:
      overrides?.input ??
      "/home/user/tools/oneios-tool/target/release/oneios-tool phone switch -s R5CX315X6FT --version-code 402",
    ...(overrides?.description === undefined ? {} : { description: overrides.description }),
  };
}

function makeReasoningItem(): OrchestrationV2TurnItem {
  return {
    id: reasoningItemId,
    threadId,
    runId,
    nodeId: NodeId.make("node-0"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "reasoning",
    text: "Initiating the device switching sequence for the S24 Ultra to native iOS 27.3.",
    streaming: false,
  };
}

function makeLayer(options: {
  readonly item: OrchestrationV2TurnItem | null;
  readonly reasoning?: OrchestrationV2TurnItem;
  readonly runStatus?: OrchestrationV2Run["status"];
  readonly onGenerate: (input: {
    readonly command: string;
    readonly context?: string | undefined;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<{ readonly summary: string }, TextGenerationError>;
}) {
  const thread = {
    id: threadId,
    projectId,
    worktreePath: null,
    modelSelection: threadModel,
  } as unknown as OrchestrationV2AppThread;
  const run = {
    id: runId,
    status: options.runStatus ?? "running",
    modelSelection: runModel,
  } as unknown as OrchestrationV2Run;

  const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getTurnItem: () => Effect.succeed({ item: options.item }),
    getThreadRecords: () =>
      Effect.succeed({
        thread,
        runs: [run],
        turnItems: options.reasoning ? [options.reasoning] : [],
      }),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const projectsLayer = Layer.succeed(ProjectStore.ProjectStoreV2, {
    get: () =>
      Effect.succeedSome({
        id: projectId,
        workspaceRoot: process.cwd(),
      }),
  } as unknown as ProjectStore.ProjectStoreV2["Service"]);

  const textGenBase = TextGenerationOperations.fromRunner("Test", () =>
    Effect.fail(new TextGenerationError({ operation: "unused", detail: "unused" })),
  );
  const textGenerationLayer = Layer.succeed(TextGeneration.TextGeneration, {
    ...textGenBase,
    generateCommandSummary: (input) =>
      options.onGenerate({
        command: input.command,
        context: input.context,
        modelSelection: input.modelSelection,
      }),
  });

  return CommandSummaryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(threadsLayer, projectsLayer, textGenerationLayer, NodeServices.layer),
    ),
  );
}

describe("CommandSummaryService", () => {
  it.effect(
    "summarizes commands using the run's model without heavy reasoning options and caches",
    () =>
      Effect.gen(function* () {
        const calls: Array<{
          readonly command: string;
          readonly context?: string | undefined;
          readonly modelSelection: ModelSelection;
        }> = [];
        const gate = yield* Deferred.make<void>();
        const layer = makeLayer({
          item: makeCommandItem(),
          reasoning: makeReasoningItem(),
          onGenerate: (input) =>
            Effect.gen(function* () {
              calls.push(input);
              yield* Deferred.await(gate);
              return { summary: "Switching S24 Ultra to native iOS 402" };
            }),
        });

        const result = yield* Effect.gen(function* () {
          const service = yield* CommandSummaryService.CommandSummaryService;
          const firstFiber = yield* Effect.forkChild(
            service.summarizeCommand({ threadId, itemId }),
          );
          const secondFiber = yield* Effect.forkChild(
            service.summarizeCommand({ threadId, itemId }),
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          const [first, second] = yield* Effect.all([
            Fiber.join(firstFiber),
            Fiber.join(secondFiber),
          ]);
          const third = yield* service.summarizeCommand({ threadId, itemId });
          return { first, second, third };
        }).pipe(Effect.provide(layer));

        expect(result.first).toEqual({ summary: "Switching S24 Ultra to native iOS 402" });
        expect(result.second).toEqual({ summary: "Switching S24 Ultra to native iOS 402" });
        expect(result.third).toEqual({ summary: "Switching S24 Ultra to native iOS 402" });
        assert.equal(calls.length, 1);
        expect(calls[0]?.modelSelection).toEqual({
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.3-mini",
        });
        expect(calls[0]?.context).toContain("S24 Ultra");
      }),
  );

  it.effect(
    "returns native provider command descriptions immediately without calling TextGeneration",
    () =>
      Effect.gen(function* () {
        let generateCalls = 0;
        const layer = makeLayer({
          item: makeCommandItem({ description: "Inspect commits implementing command summaries" }),
          onGenerate: () => {
            generateCalls += 1;
            return Effect.succeed({ summary: "Should not run" });
          },
        });

        const result = yield* Effect.gen(function* () {
          const service = yield* CommandSummaryService.CommandSummaryService;
          return yield* service.summarizeCommand({ threadId, itemId });
        }).pipe(Effect.provide(layer));

        expect(result).toEqual({ summary: "Inspect commits implementing command summaries" });
        assert.equal(generateCalls, 0);
      }),
  );

  it.effect(
    "invalidates rewritten tool input and lets a late native description supersede a generated one",
    () =>
      Effect.gen(function* () {
        const command = "project-tool sync --target staging --source ./release/current";
        const options = {
          item: makeCommandItem({ input: command }),
          onGenerate: ({ command }: { command: string }) =>
            Effect.succeed({
              summary: command.endsWith("dry-run") ? "Previewing release" : "Syncing release",
            }),
        };
        yield* Effect.gen(function* () {
          const service = yield* CommandSummaryService.CommandSummaryService;
          const original = { threadId, itemId, revision: commandSummaryRevision(command) };
          expect(yield* service.summarizeCommand(original)).toEqual({ summary: "Syncing release" });
          const rewritten = command + " --dry-run";
          options.item = makeCommandItem({ input: rewritten });
          expect(yield* service.summarizeCommand(original)).toEqual({ summary: null });
          expect(yield* service.summarizeCommand({ threadId, itemId })).toEqual({
            summary: "Previewing release",
          });
          options.item = makeCommandItem({
            input: rewritten,
            description: "Validating staging release",
          });
          expect(yield* service.summarizeCommand({ threadId, itemId })).toEqual({
            summary: "Validating staging release",
          });
        }).pipe(Effect.provide(makeLayer(options)));
      }),
  );

  it.effect("never starts model work on an old run when history is opened", () =>
    Effect.gen(function* () {
      const service = yield* CommandSummaryService.CommandSummaryService;
      expect(yield* service.summarizeCommand({ threadId, itemId })).toEqual({ summary: null });
    }).pipe(
      Effect.provide(
        makeLayer({
          item: makeCommandItem(),
          runStatus: "completed",
          onGenerate: () => Effect.die("unexpected generation"),
        }),
      ),
    ),
  );

  it.effect("bounds slow generation and caches the fallback", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let calls = 0;
      const layer = makeLayer({
        item: makeCommandItem(),
        onGenerate: () => {
          calls++;
          return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* CommandSummaryService.CommandSummaryService;
        const request = service.summarizeCommand({ threadId, itemId });
        const first = yield* Effect.forkChild(request);
        yield* Deferred.await(started);
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(first)).toEqual({ summary: null });
        expect(yield* request).toEqual({ summary: null });
        expect(calls).toBe(1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("returns null cleanly when text generation fails", () =>
    Effect.gen(function* () {
      const layer = makeLayer({
        item: makeCommandItem(),
        onGenerate: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateCommandSummary",
              detail: "provider unavailable",
            }),
          ),
      });

      const result = yield* Effect.gen(function* () {
        const service = yield* CommandSummaryService.CommandSummaryService;
        return yield* service.summarizeCommand({ threadId, itemId });
      }).pipe(Effect.provide(layer));

      expect(result).toEqual({ summary: null });
    }),
  );
});
