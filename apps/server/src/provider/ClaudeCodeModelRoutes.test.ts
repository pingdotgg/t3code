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

describe("Claude Code model routes", () => {
  it.effect(
    "a turn that starts before the first probe settles waits and then gets its routes",
    () =>
      Effect.gen(function* () {
        const haiku = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-haiku-4-5",
        } satisfies ModelSelection;
        const routes = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        const early = yield* routes
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* routes.record([
          { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
        ]);
        yield* routes.settle;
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

        // A check queued behind other instances' checks has not used the turn's wait yet.
        const queued = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        const queuedTurn = yield* queued
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("3 minutes");
        yield* queued.start;
        yield* TestClock.adjust("1 minute");
        yield* queued.record([
          { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
        ]);
        yield* queued.settle;
        assert.strictEqual(
          resolveClaudeCatalogApiModelId(yield* Fiber.join(queuedTurn), haiku),
          "haiku",
        );

        const stuck = yield* makeClaudeCodeModelRoutes(
          () => Effect.succeed("same settings"),
          "/state",
        );
        yield* stuck.start;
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
});
