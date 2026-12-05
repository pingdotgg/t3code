import * as NodeServices from "@effect/platform-node/NodeServices";
import * as BotMemoryReviewer from "@t3tools/bot-core/memory/BotMemoryReviewer";
import {
  BotId,
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  DEFAULT_BOT_MEMORY_REVIEW_MODEL,
  layerReviewExecutor,
  selectFallbackReviewModels,
} from "./BotMemoryReviewExecutor.ts";

const makeSnapshot = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly supportsTextGeneration?: boolean;
  }>;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly supportsTextGeneration?: boolean;
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(input.instanceId),
  driver: ProviderDriverKind.make(input.driver),
  enabled: input.enabled ?? true,
  installed: input.installed ?? true,
  version: "1.0.0",
  status: input.status ?? "ready",
  auth: { status: input.authStatus ?? "authenticated" },
  checkedAt: "2026-12-05T00:00:00.000Z",
  models: input.models.map((model) => ({
    slug: model.slug,
    name: model.slug,
    isCustom: false,
    capabilities: null,
    ...(model.supportsTextGeneration === undefined
      ? {}
      : { supportsTextGeneration: model.supportsTextGeneration }),
  })),
  slashCommands: [],
  skills: [],
  ...(input.supportsTextGeneration === undefined
    ? {}
    : { supportsTextGeneration: input.supportsTextGeneration }),
});

const makeRegistryLayer = (snapshots: ReadonlyArray<ServerProvider>) =>
  Layer.succeed(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    ProviderInstanceRegistry.ProviderInstanceRegistry.of({
      getInstance: () => Effect.undefined,
      listInstances: Effect.succeed(
        snapshots.map((snapshot) => ({
          instanceId: snapshot.instanceId,
          driver: snapshot.driver,
          snapshot: {
            getSnapshot: Effect.succeed(snapshot),
            refresh: Effect.succeed(snapshot),
            streamChanges: Stream.empty,
          },
        })) as never,
      ),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.die("unused"),
    }),
  );

const makeTextGenerationLayer = (
  handler: (modelSelection: ModelSelection) => Effect.Effect<string, TextGenerationError>,
) =>
  Layer.succeed(
    TextGeneration.TextGeneration,
    TextGeneration.TextGeneration.of({
      generateCommitMessage: () => Effect.die("unused"),
      generatePrContent: () => Effect.die("unused"),
      generateBranchName: () => Effect.die("unused"),
      generateThreadTitle: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
      generateTranscriptionPostProcessing: ({ modelSelection }) =>
        handler(modelSelection).pipe(Effect.map((transcription) => ({ transcription }))),
    }),
  );

describe("BotMemoryReviewExecutor", () => {
  it("selectFallbackReviewModels skips Codex, unavailable providers, and primary model", () => {
    const snapshots = [
      makeSnapshot({
        instanceId: "codex",
        driver: "codex",
        models: [{ slug: "gpt-5-mini" }],
      }),
      makeSnapshot({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [{ slug: "claude-haiku-5-5" }, { slug: "claude-sonnet-5-5" }],
      }),
      makeSnapshot({
        instanceId: "antigravity",
        driver: "antigravity",
        models: [{ slug: "gemini-4-neon" }, { slug: "gemini-4-carbon" }],
      }),
      makeSnapshot({
        instanceId: "pi",
        driver: "pi",
        models: [{ slug: "hpc-deepseek/deepseek-v4.1-flash" }, { slug: "hpc/qwen4-35b-a3b" }],
      }),
      makeSnapshot({
        instanceId: "antigravity-disabled",
        driver: "antigravity",
        enabled: false,
        models: [{ slug: "gemini-4-flash" }],
      }),
    ];

    const selected = selectFallbackReviewModels({
      primary: DEFAULT_BOT_MEMORY_REVIEW_MODEL,
      snapshots,
    });

    assert.isFalse(selected.some((item) => item.instanceId === "codex"));
    assert.isFalse(selected.some((item) => item.instanceId === "antigravity-disabled"));
    assert.isFalse(
      selected.some(
        (item) =>
          item.instanceId === DEFAULT_BOT_MEMORY_REVIEW_MODEL.instanceId &&
          item.model === DEFAULT_BOT_MEMORY_REVIEW_MODEL.model,
      ),
    );
    assert.deepStrictEqual(selected, [
      { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-sonnet-5-5" },
      { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-carbon" },
      { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
      { instanceId: ProviderInstanceId.make("pi"), model: "hpc-deepseek/deepseek-v4.1-flash" },
      { instanceId: ProviderInstanceId.make("pi"), model: "hpc/qwen4-35b-a3b" },
    ]);
  });

  it.effect("uses primary model directly when it succeeds", () =>
    Effect.gen(function* () {
      const attempted: Array<string> = [];
      const layer = layerReviewExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest("/tmp", { prefix: "t3-bot-review-exec-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            makeTextGenerationLayer((selection) => {
              attempted.push(`${selection.instanceId}:${selection.model}`);
              return Effect.succeed('{"add":[],"update":[],"forget":[]}');
            }),
            makeRegistryLayer([]),
          ),
        ),
      );
      const result = yield* Effect.flatMap(BotMemoryReviewer.BotMemoryReviewExecutor, (executor) =>
        executor.execute({
          botId: BotId.make("bot-1"),
          prompt: "review",
          modelSelection: null,
        }),
      ).pipe(Effect.provide(layer));
      assert.strictEqual(result, '{"add":[],"update":[],"forget":[]}');
      assert.deepStrictEqual(attempted, ["claudeAgent:claude-haiku-5-5"]);
    }),
  );

  it.effect("falls back to non-Codex provider when primary fails", () =>
    Effect.gen(function* () {
      const attempted: Array<string> = [];
      const layer = layerReviewExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest("/tmp", { prefix: "t3-bot-review-fallback-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            makeTextGenerationLayer((selection) => {
              attempted.push(`${selection.instanceId}:${selection.model}`);
              if (selection.instanceId === "antigravity") {
                return Effect.succeed('{"add":[],"update":[],"forget":[]}');
              }
              return Effect.fail(
                new TextGenerationError({
                  operation: "generateTranscriptionPostProcessing",
                  detail: "rate limited",
                }),
              );
            }),
            makeRegistryLayer([
              makeSnapshot({
                instanceId: "codex",
                driver: "codex",
                models: [{ slug: "gpt-5-mini" }],
              }),
              makeSnapshot({
                instanceId: "antigravity",
                driver: "antigravity",
                models: [{ slug: "gemini-4-carbon" }],
              }),
              makeSnapshot({
                instanceId: "pi",
                driver: "pi",
                models: [{ slug: "hpc-deepseek/deepseek-v4.1-flash" }],
              }),
            ]),
          ),
        ),
      );
      const result = yield* Effect.flatMap(BotMemoryReviewer.BotMemoryReviewExecutor, (executor) =>
        executor.execute({
          botId: BotId.make("bot-1"),
          prompt: "review",
          modelSelection: null,
        }),
      ).pipe(Effect.provide(layer));

      assert.strictEqual(result, '{"add":[],"update":[],"forget":[]}');
      assert.deepStrictEqual(attempted, [
        "claudeAgent:claude-haiku-5-5",
        "antigravity:gemini-4-carbon",
      ]);
    }),
  );

  it.effect("returns transient BotMemoryReviewExecutorError when all candidates fail", () =>
    Effect.gen(function* () {
      const layer = layerReviewExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest("/tmp", { prefix: "t3-bot-review-fail-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            makeTextGenerationLayer(() =>
              Effect.fail(
                new TextGenerationError({
                  operation: "generateTranscriptionPostProcessing",
                  detail: "all unavailable",
                }),
              ),
            ),
            makeRegistryLayer([
              makeSnapshot({
                instanceId: "pi",
                driver: "pi",
                models: [{ slug: "hpc-deepseek/deepseek-v4.1-flash" }],
              }),
            ]),
          ),
        ),
      );
      const outcome = yield* Effect.flatMap(BotMemoryReviewer.BotMemoryReviewExecutor, (executor) =>
        Effect.result(
          executor.execute({
            botId: BotId.make("bot-1"),
            prompt: "review",
            modelSelection: null,
          }),
        ),
      ).pipe(Effect.provide(layer));

      assert.isTrue(Result.isFailure(outcome));
      if (Result.isFailure(outcome)) {
        assert.strictEqual(outcome.failure._tag, "BotMemoryReviewExecutorError");
        assert.isTrue(outcome.failure.transient);
      }
    }),
  );
});
