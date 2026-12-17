import { assert, describe, it } from "@effect/vitest";
import { type ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { makeClaudeCodeModelRoutes } from "./ClaudeCodeModelRoutes.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeCatalogApiModelId,
} from "./ClaudeModelCatalog.ts";

const claudeSelection = (model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model,
});

describe("Claude Code model routes", () => {
  it.effect(
    "a turn that starts before the first probe settles waits and then gets its routes",
    () =>
      Effect.gen(function* () {
        const haiku = claudeSelection("claude-haiku-4-5");
        const routes = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        const early = yield* routes
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        // Recording the models alone releases the waiting turn; status checks need not finish.
        yield* routes.record(
          [{ value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" }],
          yield* routes.claim,
        );
        assert.strictEqual(
          resolveClaudeCatalogApiModelId(yield* Fiber.join(early), haiku),
          "haiku",
        );

        // A first check that never reaches the probe still releases waiting turns.
        const unprobed = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        const waiting = yield* unprobed
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* unprobed.settle;
        assert.strictEqual(yield* Fiber.join(waiting), BUNDLED_CLAUDE_MODEL_CATALOG);

        const stuck = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        const fallback = yield* stuck
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual(yield* Fiber.join(fallback), BUNDLED_CLAUDE_MODEL_CATALOG);
        // Later turns, steers and effort changes do not wait for the stuck probe again.
        const later = yield* stuck
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.timeoutOption("1 second"), Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(yield* Fiber.join(later), Option.some(BUNDLED_CLAUDE_MODEL_CATALOG));
      }),
  );

  it.effect("a turn whose launch settings pick the model does not wait for the probe", () =>
    Effect.gen(function* () {
      const routes = yield* makeClaudeCodeModelRoutes(() => Effect.succeed("same"), "/state");
      const waiting = yield* routes
        .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.strictEqual(
        yield* routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project", {
          env: { CLAUDE_CODE_USE_BEDROCK: "1" },
        }),
        BUNDLED_CLAUDE_MODEL_CATALOG,
      );
      // It does not release turns that still depend on the probe.
      assert.isUndefined(waiting.pollUnsafe());
      yield* routes.settle;
      yield* Fiber.join(waiting);
    }),
  );

  it.effect("a probe that started earlier but reports later keeps the newer routes", () =>
    Effect.gen(function* () {
      const haiku = claudeSelection("claude-haiku-4-5");
      const sonnet = claudeSelection("claude-sonnet-4-6");
      const routes = yield* makeClaudeCodeModelRoutes(() => Effect.succeed("same"), "/state");
      const older = yield* routes.claim;
      const newer = yield* routes.claim;
      yield* routes.record(
        [{ value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" }],
        newer,
      );
      yield* routes.record(
        [{ value: "sonnet", resolvedModel: "us.anthropic.claude-sonnet-4-6-v1" }],
        older,
      );
      const latest = yield* routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project");
      assert.strictEqual(resolveClaudeCatalogApiModelId(latest, haiku), "haiku");
      assert.strictEqual(resolveClaudeCatalogApiModelId(latest, sonnet), "claude-sonnet-4-6");
    }),
  );
});
