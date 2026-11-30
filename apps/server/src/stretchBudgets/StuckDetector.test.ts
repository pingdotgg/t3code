import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as StuckDetector from "./StuckDetector.ts";

describe("StuckDetector", () => {
  it.effect("returns none without calling judge for repeated succeeding commands (A-F8)", () =>
    Effect.gen(function* () {
      let judgeCalls = 0;
      const commands = Array.from({ length: 5 }, () => ({
        input: "pnpm test src/foo.test.ts",
        exitCode: 0,
        output: "PASS",
      }));

      expect(StuckDetector.detectFailureRepetition(commands)).toBeNull();

      const decision = yield* StuckDetector.evaluateStuck({
        commands,
        shadowMode: false,
        priorConfirmedHits: 0,
        judge: () => {
          judgeCalls += 1;
          return Effect.succeed({ verdict: 1, reason: "should not run" });
        },
      });

      expect(decision).toEqual({ action: "none" });
      expect(judgeCalls).toBe(0);
    }),
  );

  it.effect(
    "detects same failing command 3x in window 8 after normalizing numbers/timestamps and gates by judge verdict",
    () =>
      Effect.gen(function* () {
        const commands: ReadonlyArray<StuckDetector.StuckCommandObservation> = [
          { input: "pnpm test --port 3001 --at 2026-11-28T12:00:01Z", exitCode: 1, output: "fail" },
          { input: "git status", exitCode: 0, output: "clean" },
          { input: "pnpm test --port 3002 --at 2026-11-28T12:00:05Z", exitCode: 1, output: "fail" },
          { input: "ls -la", exitCode: 0, output: "ok" },
          { input: "pnpm test --port 3003 --at 2026-11-28T12:00:09Z", exitCode: 1, output: "fail" },
        ];

        const signal = StuckDetector.detectFailureRepetition(commands);
        expect(signal).not.toBeNull();
        expect(signal?.reason).toBe("same_failing_command");
        expect(signal?.count).toBe(3);

        const rejected = yield* StuckDetector.evaluateStuck({
          commands,
          shadowMode: false,
          priorConfirmedHits: 0,
          judge: () => Effect.succeed({ verdict: 0.3, reason: "iterating on failing test" }),
        });
        expect(rejected).toEqual({ action: "none", rejectedByJudge: true });

        const shadow = yield* StuckDetector.evaluateStuck({
          commands,
          shadowMode: true,
          priorConfirmedHits: 0,
          judge: () => Effect.succeed({ verdict: 0.8, reason: "repeating same failure" }),
        });
        expect(shadow.action).toBe("shadow_log");
        if (shadow.action === "shadow_log") {
          expect(shadow.signal.reason).toBe("same_failing_command");
          expect(shadow.verdict.verdict).toBe(0.8);
        }

        const firstHit = yield* StuckDetector.evaluateStuck({
          commands,
          shadowMode: false,
          priorConfirmedHits: 0,
          judge: () => Effect.succeed({ verdict: 0.8, reason: "repeating same failure" }),
        });
        expect(firstHit.action).toBe("steer_note");

        const secondHit = yield* StuckDetector.evaluateStuck({
          commands,
          shadowMode: false,
          priorConfirmedHits: 1,
          judge: () => Effect.succeed({ verdict: 0.8, reason: "still repeating same failure" }),
        });
        expect(secondHit.action).toBe("pause_stretch");
      }),
  );

  it.effect(
    "triggers on 4 consecutive failures across distinct commands and resets on success",
    () =>
      Effect.gen(function* () {
        const broken = [
          { input: "cmd-a", exitCode: 1 },
          { input: "cmd-b", exitCode: 2 },
          { input: "cmd-c", exitCode: 127 },
          { input: "cmd-d", exitCode: 1 },
        ];
        const signal = StuckDetector.detectFailureRepetition(broken);
        expect(signal?.reason).toBe("consecutive_failures");
        expect(signal?.count).toBe(4);

        const interrupted = [
          { input: "cmd-a", exitCode: 1 },
          { input: "cmd-b", exitCode: 1 },
          { input: "cmd-ok", exitCode: 0 },
          { input: "cmd-c", exitCode: 1 },
          { input: "cmd-d", exitCode: 1 },
        ];
        expect(StuckDetector.detectFailureRepetition(interrupted)).toBeNull();

        const boundaryAccepted = yield* StuckDetector.evaluateStuck({
          commands: broken,
          shadowMode: false,
          priorConfirmedHits: 0,
          judge: () => Effect.succeed({ verdict: 0.6, reason: "threshold boundary" }),
        });
        expect(boundaryAccepted.action).toBe("steer_note");
      }),
  );

  it("ignores failing commands outside the sliding window and ignores null exit codes", () => {
    const oldFailures = [
      { input: "pnpm build", exitCode: 1 },
      { input: "pnpm build", exitCode: 1 },
      { input: "ok-1", exitCode: 0 },
      { input: "ok-2", exitCode: 0 },
      { input: "ok-3", exitCode: 0 },
      { input: "ok-4", exitCode: 0 },
      { input: "ok-5", exitCode: 0 },
      { input: "ok-6", exitCode: 0 },
      { input: "ok-7", exitCode: 0 },
      { input: "pnpm build", exitCode: 1 },
    ];
    expect(StuckDetector.detectFailureRepetition(oldFailures)).toBeNull();

    const pendingCommands = [
      { input: "pnpm dev", exitCode: null },
      { input: "pnpm dev", exitCode: null },
      { input: "pnpm dev", exitCode: null },
      { input: "pnpm dev", exitCode: null },
    ];
    expect(StuckDetector.detectFailureRepetition(pendingCommands)).toBeNull();
  });
});
