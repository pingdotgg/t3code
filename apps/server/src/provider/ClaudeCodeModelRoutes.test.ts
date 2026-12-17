import { assert, describe, it } from "@effect/vitest";
import { type ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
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
        yield* routes.record([
          { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
        ]);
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

  it.effect(
    "unblocks explicit launch model overrides immediately without settling concurrent routes",
    () =>
      Effect.gen(function* () {
        const haiku = claudeSelection("claude-haiku-4-5");
        const haikuAlias = claudeSelection("haiku-4.5");
        const routes = yield* makeClaudeCodeModelRoutes(
          (cwd) => Effect.succeed(cwd === "/project-override" ? "project settings" : "same"),
          "/state",
        );

        const waitingMatching = yield* routes
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project")
          .pipe(Effect.forkChild({ startImmediately: true }));
        const waitingUnrelatedLaunch = yield* routes
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project", { env: { UNRELATED: "1" } })
          .pipe(Effect.forkChild({ startImmediately: true }));
        const waitingProjectOverride = yield* routes
          .route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project-override")
          .pipe(Effect.forkChild({ startImmediately: true }));

        for (const launchSettings of [
          { modelOverrides: { "claude-haiku-4-5": "custom-haiku" } },
          { availableModels: ["claude-haiku-4-5"] },
          { env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" } },
          { env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "us.anthropic.claude-haiku-custom" } },
          { env: { CLAUDE_CODE_USE_BEDROCK: "1" } },
        ]) {
          assert.strictEqual(
            yield* routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project", launchSettings),
            BUNDLED_CLAUDE_MODEL_CATALOG,
          );
        }

        // Launch overrides must not have settled the gate for concurrent callers.
        assert.isUndefined(waitingMatching.pollUnsafe());
        assert.isUndefined(waitingUnrelatedLaunch.pollUnsafe());
        assert.isUndefined(waitingProjectOverride.pollUnsafe());

        yield* routes.record([
          { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
        ]);

        const routedMatching = yield* Fiber.join(waitingMatching);
        assert.strictEqual(resolveClaudeCatalogApiModelId(routedMatching, haiku), "haiku");
        assert.strictEqual(resolveClaudeCatalogApiModelId(routedMatching, haikuAlias), "haiku");
        assert.strictEqual(
          resolveClaudeCatalogApiModelId(yield* Fiber.join(waitingUnrelatedLaunch), haiku),
          "haiku",
        );
        assert.strictEqual(yield* Fiber.join(waitingProjectOverride), BUNDLED_CLAUDE_MODEL_CATALOG);
      }),
  );

  it.effect(
    "skips probe settings lookup for first-party models, applies refreshed routes, and ignores stale completions",
    () =>
      Effect.gen(function* () {
        const haiku = claudeSelection("claude-haiku-4-5");
        const sonnet = claudeSelection("claude-sonnet-4-6");
        const keyCalls: Array<string | null> = [];
        const staleKeyGate = yield* Deferred.make<void>();
        const staleKeyStarted = yield* Deferred.make<void>();
        let gateFirstProbeKey = false;

        const routes = yield* makeClaudeCodeModelRoutes((cwd) => {
          keyCalls.push(cwd);
          if (gateFirstProbeKey && cwd === "/state") {
            gateFirstProbeKey = false;
            return Deferred.succeed(staleKeyStarted, undefined).pipe(
              Effect.andThen(Deferred.await(staleKeyGate)),
              Effect.as("same"),
            );
          }
          return Effect.succeed("same");
        }, "/state");

        // First-party models need no route remapping, so record avoids resolving settings.
        yield* routes.record([
          { value: "default", resolvedModel: "claude-opus-5-5" },
          { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001" },
        ]);
        assert.deepStrictEqual(keyCalls, []);
        assert.strictEqual(
          yield* routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project"),
          BUNDLED_CLAUDE_MODEL_CATALOG,
        );

        // An overlapping older record must not overwrite a newer refreshed selection.
        gateFirstProbeKey = true;
        const staleRecord = yield* routes
          .record([
            { value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
          ])
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(staleKeyStarted);

        yield* routes.record([
          { value: "sonnet", resolvedModel: "us.anthropic.claude-sonnet-4-6-v1" },
        ]);
        yield* Deferred.succeed(staleKeyGate, undefined);
        yield* Fiber.join(staleRecord);

        const refreshed = yield* routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project");
        assert.strictEqual(resolveClaudeCatalogApiModelId(refreshed, sonnet), "sonnet");
        assert.strictEqual(resolveClaudeCatalogApiModelId(refreshed, haiku), "claude-haiku-4-5");

        // A probe claimed earlier that finishes init later also leaves newer routes untouched.
        const olderProbe = yield* routes.claim;
        const newerProbe = yield* routes.claim;
        yield* routes.record(
          [{ value: "haiku", resolvedModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0" }],
          newerProbe,
        );
        yield* routes.record(
          [{ value: "sonnet", resolvedModel: "us.anthropic.claude-sonnet-4-6-v1" }],
          olderProbe,
        );
        const latest = yield* routes.route(BUNDLED_CLAUDE_MODEL_CATALOG, "/project");
        assert.strictEqual(resolveClaudeCatalogApiModelId(latest, haiku), "haiku");
        assert.strictEqual(resolveClaudeCatalogApiModelId(latest, sonnet), "claude-sonnet-4-6");
      }),
  );
});
