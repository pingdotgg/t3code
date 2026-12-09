import type { SandboxBootPhase } from "@t3tools/contracts/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  runSandboxBoot,
  SandboxBootStepError,
  type SandboxBootConfig,
  type SandboxBootDeps,
} from "./sandboxBoot.ts";

const BASE_CONFIG: SandboxBootConfig = {
  stateDir: "/tmp/test-t3-userdata",
  statusPath: "/tmp/t3-sandbox-boot-test.json",
  serverArgs: ["--port", "3773"],
  serverPort: 3773,
  backupToken: "backup-token",
  backupCredentialsUrl: "https://backup.example.test/",
};

const makeDeps = Effect.fn("SandboxBootTest.makeDeps")(function* (
  overrides: Partial<SandboxBootDeps> = {},
) {
  const phases = yield* Ref.make<ReadonlyArray<SandboxBootPhase>>([]);
  const commands = yield* Ref.make<ReadonlyArray<string>>([]);
  const shutdown = yield* Deferred.make<void>();
  const stopped = yield* Ref.make<ReadonlyArray<string>>([]);

  const deps: SandboxBootDeps = {
    dbExists: () => Effect.succeed(false),
    writeStatus: (_path, phase) => Ref.update(phases, (list) => [...list, phase]),
    fetchBackupTarget: () =>
      Effect.succeed({
        bucket: "plana-backups",
        endpoint: "https://r2.example.test",
        prefix: "env-1/",
      }),
    runCommand: ({ command, args }) =>
      Ref.update(commands, (list) => [...list, `${command} ${args.join(" ")}`]),
    probeServerReady: () => Effect.succeed(true),
    startLongLived: ({ command }) =>
      Effect.succeed({
        exited: Effect.never,
        stop: Ref.update(stopped, (list) => [...list, command]),
      }),
    awaitShutdownSignal: Deferred.await(shutdown),
    ...overrides,
  };

  return { deps, phases, commands, shutdown, stopped };
});

describe("runSandboxBoot", () => {
  it.effect(
    "transitions restoring -> starting -> serving, uses Litestream restore flags, and flushes on shutdown",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDeps();
        const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, harness.deps));

        yield* Effect.yieldNow;
        yield* Deferred.succeed(harness.shutdown, undefined);
        yield* Fiber.join(fiber);

        const phases = (yield* Ref.get(harness.phases)).map((entry) => entry.phase);
        expect(phases).toEqual(["restoring", "restoring", "starting", "serving"]);

        const commands = yield* Ref.get(harness.commands);
        expect(commands[0]).toContain("rclone copy");
        expect(commands[1]).toContain("litestream restore -if-db-not-exists -if-replica-exists -o");
        // Final sync on shutdown
        expect(commands.at(-1)).toContain("rclone sync");
        expect(yield* Ref.get(harness.stopped)).toEqual(["t3", "litestream"]);
      }),
  );

  it.effect("fails with backup_credentials_failed after bounded retries", () =>
    Effect.gen(function* () {
      const fetchAttempts = yield* Ref.make(0);
      const harness = yield* makeDeps({
        fetchBackupTarget: () =>
          Ref.update(fetchAttempts, (count) => count + 1).pipe(
            Effect.andThen(
              Effect.fail(
                new SandboxBootStepError({
                  reason: "backup_credentials_failed",
                  detail: "HTTP 503",
                }),
              ),
            ),
          ),
      });

      const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, harness.deps));
      for (let i = 0; i < 4; i += 1) {
        yield* Effect.yieldNow;
        yield* TestClock.adjust("2 seconds");
      }
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* Ref.get(fetchAttempts)).toBe(5);
      const lastPhase = (yield* Ref.get(harness.phases)).at(-1);
      expect(lastPhase?.phase).toBe("failed");
      if (lastPhase?.phase === "failed") {
        expect(lastPhase.reason).toBe("backup_credentials_failed");
      }
    }),
  );

  it.effect("fails with backup_restore_failed after bounded retries", () =>
    Effect.gen(function* () {
      const restoreAttempts = yield* Ref.make(0);
      const harness = yield* makeDeps({
        runCommand: ({ command }) =>
          command === "rclone"
            ? Ref.update(restoreAttempts, (count) => count + 1).pipe(
                Effect.andThen(
                  Effect.fail(
                    new SandboxBootStepError({
                      reason: "backup_restore_failed",
                      detail: "rclone exited 1",
                    }),
                  ),
                ),
              )
            : Effect.void,
      });

      const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, harness.deps));
      for (let i = 0; i < 3; i += 1) {
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 seconds");
      }
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* Ref.get(restoreAttempts)).toBe(4);
      const lastPhase = (yield* Ref.get(harness.phases)).at(-1);
      expect(lastPhase?.phase).toBe("failed");
      if (lastPhase?.phase === "failed") {
        expect(lastPhase.reason).toBe("backup_restore_failed");
      }
    }),
  );

  it.effect("skips restore when statev2.sqlite already exists", () =>
    Effect.gen(function* () {
      const harness = yield* makeDeps({
        dbExists: () => Effect.succeed(true),
      });
      const fiber = yield* Effect.forkChild(runSandboxBoot(BASE_CONFIG, harness.deps));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(harness.shutdown, undefined);
      yield* Fiber.join(fiber);

      const phases = (yield* Ref.get(harness.phases)).map((entry) => entry.phase);
      expect(phases).toEqual(["starting", "serving"]);
      expect(
        (yield* Ref.get(harness.commands)).some((cmd) => cmd.startsWith("litestream restore")),
      ).toBe(false);
    }),
  );
});
