import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Detects Chromium's browser-side WidgetInputHandler input-pipe wedge.
export interface InputPipeProbeRequest {
  readonly probeId: number;
  readonly canaryPoint: { readonly x: number; readonly y: number } | null;
  readonly freshWindowMs: number | null;
}

const InputPipeProbeReply = Schema.Struct({
  probeId: Schema.Int,
  trustedInputSeq: Schema.Int,
  msSinceLastTrustedInput: Schema.NullOr(Schema.Number),
  canaryTargetsApp: Schema.Boolean,
});
export type InputPipeProbeReply = typeof InputPipeProbeReply.Type;
const isReply = Schema.is(InputPipeProbeReply);

export interface InputPipeRecoveryDetails {
  readonly trigger: "focus" | "input";
  readonly attempt: number;
  readonly probeLatencyMs: number;
}

const tryCall = (fn: () => void): boolean => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};

export const INPUT_PIPE_ACK_GRACE_MS = 250;
export const INPUT_PIPE_FOCUS_SETTLE_MS = 300;
export const INPUT_PIPE_CANARY_SETTLE_MS = 300;
export const INPUT_PIPE_CANARY_RETRY_DELAY_MS = 350;
export const INPUT_PIPE_PROBE_TIMEOUT_MS = 500;
export const INPUT_PIPE_HEALTHY_COOLDOWN_MS = 2_000;
export const INPUT_PIPE_RECOVERY_COOLDOWN_MS = 30_000;
const MAX_RECOVERIES = 3;
const TRIGGER_SLACK_MS = 50;

export const makeInputPipeWatchdog = Effect.fn("desktop.window.makeInputPipeWatchdog")(
  function* (options: {
    readonly isWindowEligible: () => boolean;
    readonly sendProbe: (request: InputPipeProbeRequest) => void;
    readonly sendCanaryMouseMove: (x: number, y: number) => void;
    readonly onRecover: (details: InputPipeRecoveryDetails) => void;
  }) {
    const clock = yield* Clock.Clock;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const now = () => clock.currentTimeMillisUnsafe();
    let ready = false;
    let blurred = false;
    let healthyAt = -Infinity;
    let recoveredAt = -Infinity;
    let recoveries = 0;
    let checkSeq = 0;
    let probeSeq = 1;
    let canaryIdx = 0;
    let fiber: Fiber.Fiber<void> | undefined;
    let pending: { id: number; d: Deferred.Deferred<InputPipeProbeReply> } | undefined;

    const clearPending = (id: number) => {
      if (pending?.id === id) pending = undefined;
    };
    const clearFiber = (id: number) => {
      if (id === checkSeq) fiber = undefined;
    };
    const cancel = () => {
      checkSeq += 1;
      if (fiber !== undefined) {
        runFork(Fiber.interrupt(fiber));
        fiber = undefined;
      }
    };
    const current = (id: number) => id === checkSeq && ready && options.isWindowEligible();
    const nextX = () => 1 + (canaryIdx++ % 2);
    const within = (since: number, ms: number) => now() - since >= 0 && now() - since < ms;
    const markHealthy = (reset = true) => {
      if (reset) recoveries = 0;
      healthyAt = now();
    };
    const canRecover = () =>
      !within(recoveredAt, INPUT_PIPE_RECOVERY_COOLDOWN_MS) && recoveries < MAX_RECOVERIES;

    const probe = Effect.fnUntraced(function* (
      canaryPoint: InputPipeProbeRequest["canaryPoint"],
      freshWindowMs: number | null,
    ) {
      const id = probeSeq++;
      const sentAt = now();
      const d = yield* Deferred.make<InputPipeProbeReply>();
      pending = { id, d };
      if (!tryCall(() => options.sendProbe({ probeId: id, canaryPoint, freshWindowMs }))) {
        clearPending(id);
        return null;
      }
      const reply = yield* Deferred.await(d).pipe(
        Effect.timeoutOption(INPUT_PIPE_PROBE_TIMEOUT_MS),
        Effect.ensuring(Effect.sync(() => clearPending(id))),
      );
      return Option.isSome(reply)
        ? { ...reply.value, latencyMs: Math.max(0, now() - sentAt) }
        : null;
    });

    const canary = Effect.fnUntraced(function* (id: number, x: number) {
      if (!tryCall(() => options.sendCanaryMouseMove(x, 1))) return null;
      yield* Effect.sleep(INPUT_PIPE_CANARY_SETTLE_MS);
      const reply = current(id) ? yield* probe({ x, y: 1 }, null) : null;
      return reply?.canaryTargetsApp && current(id) ? reply : null;
    });

    const startCheck = (trigger: "focus" | "input", delayMs: number) => {
      const id = ++checkSeq;
      const triggerAt = now();
      fiber = runFork(
        Effect.gen(function* () {
          yield* Effect.sleep(delayMs);
          if (!current(id)) return;
          const x = nextX();
          const freshMs =
            Math.min(Math.max(0, now() - triggerAt), delayMs + INPUT_PIPE_PROBE_TIMEOUT_MS) +
            TRIGGER_SLACK_MS;
          const base = yield* probe(canRecover() ? { x, y: 1 } : null, freshMs);
          if (base === null || !current(id)) return;
          if (base.trustedInputSeq > 0) recoveries = 0;
          if (base.msSinceLastTrustedInput !== null && base.msSinceLastTrustedInput <= freshMs)
            return markHealthy();
          if (!canRecover()) return markHealthy(false);
          if (!base.canaryTargetsApp) return;
          let check = yield* canary(id, x);
          if (check !== null && check.trustedInputSeq <= base.trustedInputSeq) {
            yield* Effect.sleep(INPUT_PIPE_CANARY_RETRY_DELAY_MS);
            check = current(id) ? yield* canary(id, nextX()) : null;
          }
          if (check === null) return;
          if (check.trustedInputSeq > base.trustedInputSeq) return markHealthy();
          if (!canRecover()) return;
          ready = false;
          recoveredAt = now();
          recoveries += 1;
          options.onRecover({ trigger, attempt: recoveries, probeLatencyMs: check.latencyMs });
        }).pipe(Effect.ensuring(Effect.sync(() => clearFiber(id)))),
      );
    };

    return {
      onDidFinishLoad() {
        cancel();
        ready = true;
        blurred = false;
        healthyAt = -Infinity;
      },
      disarm() {
        cancel();
        ready = false;
      },
      onBlur() {
        blurred = true;
        cancel();
      },
      onFocus() {
        if (!blurred || !ready || !options.isWindowEligible()) return;
        blurred = false;
        cancel();
        startCheck("focus", INPUT_PIPE_FOCUS_SETTLE_MS);
      },
      onBrowserInput() {
        if (!ready || fiber !== undefined || within(healthyAt, INPUT_PIPE_HEALTHY_COOLDOWN_MS))
          return;
        if (options.isWindowEligible()) startCheck("input", INPUT_PIPE_ACK_GRACE_MS);
      },
      onProbeReply(raw: unknown) {
        if (isReply(raw) && pending?.id === raw.probeId)
          Deferred.doneUnsafe(pending.d, Exit.succeed(raw));
      },
    };
  },
);
