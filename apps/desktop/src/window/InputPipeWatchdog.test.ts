import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  INPUT_PIPE_ACK_GRACE_MS,
  INPUT_PIPE_CANARY_RETRY_DELAY_MS,
  INPUT_PIPE_CANARY_SETTLE_MS,
  INPUT_PIPE_FOCUS_SETTLE_MS,
  INPUT_PIPE_HEALTHY_COOLDOWN_MS,
  INPUT_PIPE_PROBE_TIMEOUT_MS,
  INPUT_PIPE_RECOVERY_COOLDOWN_MS,
  type InputPipeProbeReply,
  type InputPipeProbeRequest,
  type InputPipeRecoveryDetails,
  makeInputPipeWatchdog,
} from "./InputPipeWatchdog.ts";

interface HarnessOptions {
  readonly respondToProbe?: (request: InputPipeProbeRequest) => InputPipeProbeReply | null;
  readonly onCanary?: (x: number, y: number) => void;
}

const makeHarness = (initial: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const nowMs = () => clock.currentTimeMillisUnsafe();

    let eligible = true;
    let trustedInputSeq = 0;
    let lastTrustedInputAtMs: number | null = null;
    let canaryTargetsApp = true;
    let wedged = false;
    let rendererHung = false;

    const sentProbes: InputPipeProbeRequest[] = [];
    const sentCanaries: Array<readonly [number, number]> = [];
    const recoveries: InputPipeRecoveryDetails[] = [];

    const watchdog = yield* makeInputPipeWatchdog({
      isWindowEligible: () => eligible,
      sendProbe: (request) => {
        sentProbes.push(request);
        if (rendererHung) return;
        const custom = initial.respondToProbe?.(request);
        if (custom !== undefined) {
          if (custom !== null) {
            queueMicrotask(() => watchdog.onProbeReply(custom));
          }
          return;
        }
        const reply: InputPipeProbeReply = {
          probeId: request.probeId,
          trustedInputSeq,
          msSinceLastTrustedInput:
            lastTrustedInputAtMs === null ? null : Math.max(0, nowMs() - lastTrustedInputAtMs),
          canaryTargetsApp,
        };
        queueMicrotask(() => watchdog.onProbeReply(reply));
      },
      sendCanaryMouseMove: (x, y) => {
        sentCanaries.push([x, y]);
        initial.onCanary?.(x, y);
        if (!wedged) {
          trustedInputSeq += 1;
          lastTrustedInputAtMs = nowMs();
        }
      },
      onRecover: (details) => {
        recoveries.push(details);
      },
    });

    const deliverTrustedInput = () => {
      trustedInputSeq += 1;
      lastTrustedInputAtMs = nowMs();
    };

    return {
      watchdog,
      sentProbes,
      sentCanaries,
      recoveries,
      deliverTrustedInput,
      setEligible: (value: boolean) => {
        eligible = value;
      },
      setCanaryTargetsApp: (value: boolean) => {
        canaryTargetsApp = value;
      },
      setWedged: (value: boolean) => {
        wedged = value;
      },
      setRendererHung: (value: boolean) => {
        rendererHung = value;
      },
      resetRendererState: () => {
        trustedInputSeq = 0;
        lastTrustedInputAtMs = null;
      },
    };
  });

const advanceSteps = (steps: readonly number[]) =>
  Effect.forEach(steps, (ms) =>
    TestClock.adjust(ms).pipe(
      Effect.andThen(Effect.promise(() => Promise.resolve())),
      Effect.andThen(Effect.promise(() => Promise.resolve())),
    ),
  );

describe("InputPipeWatchdog", () => {
  it.effect("sends zero synthetic canaries when real user input reaches the renderer", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.watchdog.onDidFinishLoad();

      // Fresh real input marks healthy even when canaryTargetsApp is false (e.g. preload
      // skipped hit-testing because fresh input already proved health).
      h.setCanaryTargetsApp(false);
      h.watchdog.onBrowserInput();
      h.deliverTrustedInput();

      yield* advanceSteps([INPUT_PIPE_ACK_GRACE_MS + 10]);

      assert.equal(h.sentProbes.length, 1);
      assert.isNotNull(h.sentProbes[0]?.freshWindowMs);
      assert.equal(h.sentCanaries.length, 0);
      assert.equal(h.recoveries.length, 0);

      h.watchdog.onBrowserInput();
      yield* advanceSteps([INPUT_PIPE_HEALTHY_COOLDOWN_MS - 500]);
      assert.equal(h.sentProbes.length, 1);
      h.watchdog.disarm();
    }),
  );

  it.effect(
    "detects a wedged pipe on click #1 even when prior mouse moves incremented the counter earlier",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        h.watchdog.onDidFinishLoad();

        h.deliverTrustedInput();
        h.deliverTrustedInput();
        yield* advanceSteps([10_000]);

        h.setWedged(true);
        h.watchdog.onBrowserInput();

        // Repeated clicks must not cancel/starve the active check.
        yield* advanceSteps([100]);
        h.watchdog.onBrowserInput();
        yield* advanceSteps([100]);
        h.watchdog.onBrowserInput();

        yield* advanceSteps([
          INPUT_PIPE_ACK_GRACE_MS,
          INPUT_PIPE_CANARY_SETTLE_MS,
          INPUT_PIPE_CANARY_RETRY_DELAY_MS,
          INPUT_PIPE_CANARY_SETTLE_MS,
        ]);

        assert.deepEqual(h.sentCanaries, [
          [1, 1],
          [2, 1],
        ]);
        assert.equal(h.recoveries.length, 1);
        assert.equal(h.recoveries[0]?.trigger, "input");
        assert.equal(h.recoveries[0]?.attempt, 1);
        h.watchdog.disarm();
      }),
  );

  it.effect("detects and recovers a wedged input pipe after blur -> focus app switch", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.watchdog.onDidFinishLoad();
      h.deliverTrustedInput();
      yield* advanceSteps([5_000]);

      h.watchdog.onBlur();
      h.setWedged(true);
      h.watchdog.onFocus();

      yield* advanceSteps([
        INPUT_PIPE_FOCUS_SETTLE_MS,
        INPUT_PIPE_CANARY_SETTLE_MS,
        INPUT_PIPE_CANARY_RETRY_DELAY_MS,
        INPUT_PIPE_CANARY_SETTLE_MS,
      ]);

      assert.equal(h.sentCanaries.length, 2);
      assert.equal(h.recoveries.length, 1);
      assert.equal(h.recoveries[0]?.trigger, "focus");
      assert.equal(h.recoveries[0]?.attempt, 1);
      h.watchdog.disarm();
    }),
  );

  it.effect("stops cleanly after a single healthy canary on focus regain with no user input", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.watchdog.onDidFinishLoad();
      h.watchdog.onBlur();
      h.watchdog.onFocus();

      yield* advanceSteps([INPUT_PIPE_FOCUS_SETTLE_MS, INPUT_PIPE_CANARY_SETTLE_MS, 5_000]);

      assert.equal(h.sentCanaries.length, 1);
      assert.equal(h.recoveries.length, 0);
      h.watchdog.disarm();
    }),
  );

  it.effect(
    "does not recover when a single canary misses transiently and the second succeeds",
    () =>
      Effect.gen(function* () {
        let canaryCalls = 0;
        const h = yield* makeHarness({
          onCanary: () => {
            canaryCalls += 1;
            if (canaryCalls === 2) {
              h.setWedged(false);
              h.deliverTrustedInput();
            }
          },
        });
        h.watchdog.onDidFinishLoad();
        h.setWedged(true);
        h.watchdog.onBlur();
        h.watchdog.onFocus();

        yield* advanceSteps([
          INPUT_PIPE_FOCUS_SETTLE_MS,
          INPUT_PIPE_CANARY_SETTLE_MS,
          INPUT_PIPE_CANARY_RETRY_DELAY_MS,
          INPUT_PIPE_CANARY_SETTLE_MS,
        ]);

        assert.equal(canaryCalls, 2);
        assert.equal(h.recoveries.length, 0);
        h.watchdog.disarm();
      }),
  );

  it.effect("aborts without reloading when renderer JS is busy and IPC probe times out", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.watchdog.onDidFinishLoad();
      h.setRendererHung(true);
      h.watchdog.onBlur();
      h.watchdog.onFocus();

      yield* advanceSteps([INPUT_PIPE_FOCUS_SETTLE_MS, INPUT_PIPE_PROBE_TIMEOUT_MS + 100, 1_000]);

      assert.equal(h.sentCanaries.length, 0);
      assert.equal(h.recoveries.length, 0);
      h.watchdog.disarm();
    }),
  );

  it.effect("never recovers while the canary would miss the app or the window is ineligible", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.watchdog.onDidFinishLoad();
      h.setWedged(true);

      // Hidden page, focused webview, or a webview under the canary point.
      h.setCanaryTargetsApp(false);
      h.watchdog.onBrowserInput();
      yield* advanceSteps([INPUT_PIPE_ACK_GRACE_MS, 2_000]);
      assert.equal(h.sentCanaries.length, 0);
      assert.equal(h.recoveries.length, 0);
      h.setCanaryTargetsApp(true);

      // Open menu, locked screen, or an unfocused/hidden window.
      h.setEligible(false);
      h.watchdog.onBrowserInput();
      yield* advanceSteps([2_000]);
      assert.equal(h.sentProbes.length, 1);
      assert.equal(h.recoveries.length, 0);

      h.watchdog.disarm();
    }),
  );

  it.effect("aborts an in-flight check when the window becomes ineligible", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        onCanary: () => h.setEligible(false),
      });
      h.watchdog.onDidFinishLoad();
      h.setWedged(true);
      h.watchdog.onBrowserInput();

      yield* advanceSteps([
        INPUT_PIPE_ACK_GRACE_MS,
        INPUT_PIPE_CANARY_SETTLE_MS,
        INPUT_PIPE_CANARY_RETRY_DELAY_MS,
        INPUT_PIPE_CANARY_SETTLE_MS,
      ]);

      assert.equal(h.sentCanaries.length, 1);
      assert.equal(h.recoveries.length, 0);
      h.watchdog.disarm();
    }),
  );

  it.effect(
    "enforces recovery cooldown and max consecutive recovery budget, then resets once input returns",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        h.setWedged(true);

        const triggerFullWedge = Effect.gen(function* () {
          h.watchdog.onDidFinishLoad();
          h.resetRendererState();
          h.watchdog.onBrowserInput();
          yield* advanceSteps([
            INPUT_PIPE_ACK_GRACE_MS,
            INPUT_PIPE_CANARY_SETTLE_MS,
            INPUT_PIPE_CANARY_RETRY_DELAY_MS,
            INPUT_PIPE_CANARY_SETTLE_MS,
          ]);
        });

        yield* triggerFullWedge;
        assert.equal(h.recoveries.length, 1);
        const canariesAfterFirst = h.sentCanaries.length;

        // During cooldown, probes request no canary target and inject zero canaries.
        yield* advanceSteps([5_000]);
        yield* triggerFullWedge;
        assert.equal(h.recoveries.length, 1);
        assert.equal(h.sentCanaries.length, canariesAfterFirst);
        assert.isNull(h.sentProbes.at(-1)?.canaryPoint);

        yield* advanceSteps([INPUT_PIPE_RECOVERY_COOLDOWN_MS]);
        yield* triggerFullWedge;
        assert.equal(h.recoveries.length, 2);

        yield* advanceSteps([INPUT_PIPE_RECOVERY_COOLDOWN_MS]);
        yield* triggerFullWedge;
        assert.equal(h.recoveries.length, 3);
        const canariesAfterBudget = h.sentCanaries.length;

        // Once budget is exhausted, no further canaries are injected until real input returns.
        yield* advanceSteps([INPUT_PIPE_RECOVERY_COOLDOWN_MS]);
        yield* triggerFullWedge;
        assert.equal(h.recoveries.length, 3);
        assert.equal(h.sentCanaries.length, canariesAfterBudget);

        // Once input arrives again, consecutive recovery budget resets.
        h.setWedged(false);
        h.watchdog.onDidFinishLoad();
        h.resetRendererState();
        h.watchdog.onBrowserInput();
        h.deliverTrustedInput();
        yield* advanceSteps([INPUT_PIPE_ACK_GRACE_MS, INPUT_PIPE_HEALTHY_COOLDOWN_MS]);

        h.setWedged(true);
        yield* advanceSteps([INPUT_PIPE_RECOVERY_COOLDOWN_MS]);
        h.watchdog.onBrowserInput();
        yield* advanceSteps([
          INPUT_PIPE_ACK_GRACE_MS,
          INPUT_PIPE_CANARY_SETTLE_MS,
          INPUT_PIPE_CANARY_RETRY_DELAY_MS,
          INPUT_PIPE_CANARY_SETTLE_MS,
        ]);
        assert.equal(h.recoveries.length, 4);
        assert.equal(h.recoveries[3]?.attempt, 1);

        h.watchdog.disarm();
      }),
  );
});
