import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as SandboxWake from "./SandboxWake.ts";

const TARGET: SandboxWake.SandboxWakeTarget = {
  userId: "user_1",
  environmentId: "env-sandbox",
  httpBaseUrl: "https://env.example.test/",
};
const LONG_WAIT = Duration.minutes(5);

/** One account's sandbox: Daytona runs it on request, and its server answers once `serverUp`. */
const makeSandbox = (options: {
  readonly restartBringsServerUp: boolean;
  readonly restartFails?: boolean;
}) => {
  const sandbox = {
    serverUp: false,
    runs: 0,
    restarts: 0,
    restartAttemptedAt: undefined as number | undefined,
    runGate: undefined as Deferred.Deferred<void> | undefined,
    unlinkedGrants: [] as Array<string>,
    unlinkedGate: undefined as Deferred.Deferred<void> | undefined,
  };
  const waker = SandboxWake.makeSandboxWaker<Scope.Scope>({
    run: () =>
      Effect.gen(function* () {
        sandbox.runs += 1;
        if (sandbox.runGate !== undefined) yield* Deferred.await(sandbox.runGate);
      }),
    ensureUnlinked: (_userId, _orgId, linkGrant) =>
      Effect.gen(function* () {
        sandbox.unlinkedGrants.push(linkGrant);
        if (sandbox.unlinkedGate !== undefined) yield* Deferred.await(sandbox.unlinkedGate);
        return {
          status: "starting" as const,
          environmentId: EnvironmentId.make(TARGET.environmentId),
        };
      }),
    restart: () =>
      Effect.suspend(() => {
        sandbox.restarts += 1;
        if (options.restartFails) {
          return Effect.fail(
            new SandboxWake.SandboxWakeStepFailed({ step: "restart", cause: "daytona 503" }),
          );
        }
        sandbox.serverUp = options.restartBringsServerUp;
        return Effect.void;
      }),
    serverAnswers: () =>
      Effect.sync((): SandboxWake.SandboxServerProbe => (sandbox.serverUp ? "ready" : "not_ready")),
    restartAttemptedAt: {
      get: Effect.sync(() => sandbox.restartAttemptedAt),
      set: (atMillis) => Effect.sync(() => void (sandbox.restartAttemptedAt = atMillis)),
    },
    background: (effect) => Effect.forkScoped(effect).pipe(Effect.asVoid),
  });
  return {
    sandbox,
    awaitReady: waker.awaitReady,
    ensureUnlinked: waker.ensureUnlinked,
    clear: waker.clear,
  };
};

describe("SandboxWake.makeSandboxWaker", () => {
  it.effect("concurrent calls for one account share one Daytona wake", () =>
    Effect.gen(function* () {
      const { sandbox, awaitReady } = makeSandbox({ restartBringsServerUp: true });
      sandbox.serverUp = true;
      const gate = yield* Deferred.make<void>();
      sandbox.runGate = gate;

      const first = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
      const second = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      expect(yield* Fiber.join(first)).toEqual({ status: "ready" });
      expect(yield* Fiber.join(second)).toEqual({ status: "ready" });
      expect(sandbox.runs).toBe(1);

      // A retry just after the wake finds it ready; a later call wakes the sandbox again.
      sandbox.runGate = undefined;
      expect(yield* awaitReady(TARGET, LONG_WAIT)).toEqual({ status: "ready" });
      expect(sandbox.runs).toBe(1);
      yield* TestClock.adjust("10 seconds");
      expect(yield* awaitReady(TARGET, LONG_WAIT)).toEqual({ status: "ready" });
      expect(sandbox.runs).toBe(2);
    }),
  );

  it.effect("URL change within the ready cache window invalidates the cached readiness", () =>
    Effect.gen(function* () {
      const { sandbox, awaitReady } = makeSandbox({ restartBringsServerUp: true });
      sandbox.serverUp = true;

      expect(yield* awaitReady(TARGET, LONG_WAIT)).toEqual({ status: "ready" });
      expect(sandbox.runs).toBe(1);

      // Same URL within 10s hits cache.
      expect(yield* awaitReady(TARGET, LONG_WAIT)).toEqual({ status: "ready" });
      expect(sandbox.runs).toBe(1);

      // A different URL within 10s must not be served stale from cache.
      const rotatedTarget = { ...TARGET, httpBaseUrl: "https://env-rotated.example.test/" };
      expect(yield* awaitReady(rotatedTarget, LONG_WAIT)).toEqual({ status: "ready" });
      expect(sandbox.runs).toBe(2);
    }),
  );

  it.effect("concurrent unlinked ensures for one account share one ensure and one grant", () =>
    Effect.gen(function* () {
      const { sandbox, ensureUnlinked } = makeSandbox({ restartBringsServerUp: true });
      const gate = yield* Deferred.make<void>();
      sandbox.unlinkedGate = gate;

      const first = yield* Effect.forkChild(ensureUnlinked("user_1", "org_acme", "grant-1"));
      const second = yield* Effect.forkChild(ensureUnlinked("user_1", "org_acme", "grant-2"));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);

      const expected = {
        status: "starting" as const,
        environmentId: EnvironmentId.make(TARGET.environmentId),
      };
      expect(yield* Fiber.join(first)).toEqual(expected);
      expect(yield* Fiber.join(second)).toEqual(expected);
      expect(sandbox.unlinkedGrants).toEqual(["grant-1"]);
    }),
  );

  it.effect("a failed background handoff releases the wake for the next caller", () =>
    Effect.gen(function* () {
      for (const failHandoff of [Effect.die("handoff failed"), Effect.interrupt]) {
        let attempts = 0;
        const waker = SandboxWake.makeSandboxWaker<Scope.Scope>({
          run: () => Effect.void,
          ensureUnlinked: () => Effect.succeed({ status: "unavailable" as const }),
          restart: () => Effect.void,
          serverAnswers: () => Effect.succeed("ready" as const),
          restartAttemptedAt: { get: Effect.undefined, set: () => Effect.void },
          background: (effect) =>
            Effect.suspend(() => {
              attempts += 1;
              return attempts === 1 ? failHandoff : Effect.forkScoped(effect).pipe(Effect.asVoid);
            }),
        });
        const first = yield* Effect.forkChild(waker.awaitReady(TARGET, LONG_WAIT));
        expect((yield* Fiber.await(first))._tag).toBe("Failure");
        const next = yield* Effect.forkChild(waker.awaitReady(TARGET, Duration.seconds(6)));
        yield* TestClock.adjust("6 seconds");
        expect(yield* Fiber.join(next)).toEqual({ status: "ready" });
        expect(attempts).toBe(2);
      }
    }),
  );

  it.effect("answers starting until the server answers, then ready", () =>
    Effect.gen(function* () {
      const { sandbox, awaitReady } = makeSandbox({ restartBringsServerUp: true });

      const early = yield* Effect.forkChild(awaitReady(TARGET, Duration.seconds(5)));
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(early)).toEqual({ status: "starting" });

      sandbox.serverUp = true;
      const joined = yield* Effect.forkChild(awaitReady(TARGET, Duration.seconds(5)));
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(joined)).toEqual({ status: "ready" });
      expect(sandbox.runs).toBe(1);
      expect(sandbox.restarts).toBe(0);
    }),
  );

  it.effect("restarts a running sandbox whose server never answers, once", () =>
    Effect.gen(function* () {
      const { sandbox, awaitReady } = makeSandbox({ restartBringsServerUp: true });

      const woken = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
      yield* TestClock.adjust(SandboxWake.SERVER_ANSWER_TIMEOUT);
      expect(yield* Fiber.join(woken)).toEqual({ status: "ready" });
      expect(sandbox.restarts).toBe(1);
      expect(sandbox.restartAttemptedAt).toBeUndefined();
    }),
  );

  it.effect(
    "a restart that does not bring the server back is cooled down, then retries after cooldown or clear",
    () =>
      Effect.gen(function* () {
        const { sandbox, awaitReady, clear } = makeSandbox({ restartBringsServerUp: false });

        const first = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
        yield* TestClock.adjust(
          Duration.sum(SandboxWake.SERVER_ANSWER_TIMEOUT, SandboxWake.SERVER_ANSWER_TIMEOUT),
        );
        expect(yield* Fiber.join(first)).toEqual({ status: "failed", reason: "timed_out" });
        expect(sandbox.restarts).toBe(1);

        // Within the 15-minute cooldown, a second wake does not restart again.
        const second = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
        yield* TestClock.adjust(SandboxWake.SERVER_ANSWER_TIMEOUT);
        expect(yield* Fiber.join(second)).toEqual({ status: "failed", reason: "timed_out" });
        expect(sandbox.restarts).toBe(1);

        // After the 15-minute cooldown expires, restart is allowed again.
        yield* TestClock.adjust(SandboxWake.RESTART_COOLDOWN);
        const afterCooldown = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
        yield* TestClock.adjust(
          Duration.sum(SandboxWake.SERVER_ANSWER_TIMEOUT, SandboxWake.SERVER_ANSWER_TIMEOUT),
        );
        expect(yield* Fiber.join(afterCooldown)).toEqual({
          status: "failed",
          reason: "timed_out",
        });
        expect(sandbox.restarts).toBe(2);

        // Clearing DO state resets the cooldown immediately.
        yield* clear();
        expect(sandbox.restartAttemptedAt).toBeUndefined();
        const afterClear = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
        yield* TestClock.adjust(
          Duration.sum(SandboxWake.SERVER_ANSWER_TIMEOUT, SandboxWake.SERVER_ANSWER_TIMEOUT),
        );
        expect(yield* Fiber.join(afterClear)).toEqual({ status: "failed", reason: "timed_out" });
        expect(sandbox.restarts).toBe(3);

        // Once the server has answered, a later crash earns a restart again.
        sandbox.serverUp = true;
        expect(yield* awaitReady(TARGET, LONG_WAIT)).toEqual({ status: "ready" });
        sandbox.serverUp = false;
        yield* TestClock.adjust("10 seconds");
        const afterRecovery = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
        yield* TestClock.adjust(
          Duration.sum(SandboxWake.SERVER_ANSWER_TIMEOUT, SandboxWake.SERVER_ANSWER_TIMEOUT),
        );
        yield* Fiber.join(afterRecovery);
        expect(sandbox.restarts).toBe(4);
      }),
  );

  it.effect("a restart that fails is tried again on the next wake", () =>
    Effect.gen(function* () {
      const { sandbox, awaitReady } = makeSandbox({
        restartBringsServerUp: false,
        restartFails: true,
      });
      for (const expectedRestarts of [1, 2]) {
        const wake = yield* Effect.forkChild(awaitReady(TARGET, LONG_WAIT));
        yield* TestClock.adjust(SandboxWake.SERVER_ANSWER_TIMEOUT);
        expect(yield* Fiber.join(wake)).toEqual({ status: "failed", reason: "wake_failed" });
        expect(sandbox.restarts).toBe(expectedRestarts);
      }
    }),
  );

  it.effect("a Daytona wake that fails ends failed without a restart", () =>
    Effect.gen(function* () {
      let restarts = 0;
      const waker = SandboxWake.makeSandboxWaker<Scope.Scope>({
        run: () =>
          Effect.fail(new SandboxWake.SandboxWakeStepFailed({ step: "run", cause: "quota" })),
        ensureUnlinked: () => Effect.succeed({ status: "unavailable" as const }),
        restart: () => Effect.sync(() => void (restarts += 1)),
        serverAnswers: () => Effect.succeed("not_ready" as const),
        restartAttemptedAt: { get: Effect.undefined, set: () => Effect.void },
        background: (effect) => Effect.forkScoped(effect).pipe(Effect.asVoid),
      });
      expect(yield* waker.awaitReady(TARGET, LONG_WAIT)).toEqual({
        status: "failed",
        reason: "wake_failed",
      });
      expect(restarts).toBe(0);
    }),
  );

  it.effect(
    "extends wait without rebooting while boot phase reports an active backup restore",
    () =>
      Effect.gen(function* () {
        let restarts = 0;
        let serverUp = false;
        const waker = SandboxWake.makeSandboxWaker<Scope.Scope>({
          run: () => Effect.void,
          ensureUnlinked: () => Effect.succeed({ status: "unavailable" as const }),
          restart: () => Effect.sync(() => void (restarts += 1)),
          serverAnswers: () =>
            Effect.sync((): SandboxWake.SandboxServerProbe => (serverUp ? "ready" : "not_ready")),
          probeBootPhase: () =>
            Clock.currentTimeMillis.pipe(
              Effect.map((updatedAtMs) => ({ phase: "restoring" as const, updatedAtMs })),
            ),
          restartAttemptedAt: { get: Effect.undefined, set: () => Effect.void },
          background: (effect) => Effect.forkScoped(effect).pipe(Effect.asVoid),
        });

        const wake = yield* Effect.forkChild(waker.awaitReady(TARGET, Duration.minutes(3)));
        // Initial 30s probe window expires while restore is still active.
        yield* TestClock.adjust(SandboxWake.SERVER_ANSWER_TIMEOUT);
        expect(restarts).toBe(0);

        // Server comes up during the restore extension window without a reboot.
        serverUp = true;
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Fiber.join(wake)).toEqual({ status: "ready" });
        expect(restarts).toBe(0);
      }),
  );

  it.effect(
    "fails immediately with backup_restore_failed without rebooting when boot phase reports failure",
    () =>
      Effect.gen(function* () {
        let restarts = 0;
        const waker = SandboxWake.makeSandboxWaker<Scope.Scope>({
          run: () => Effect.void,
          ensureUnlinked: () => Effect.succeed({ status: "unavailable" as const }),
          restart: () => Effect.sync(() => void (restarts += 1)),
          serverAnswers: () => Effect.succeed("not_ready" as const),
          probeBootPhase: () =>
            Effect.succeed({
              phase: "failed" as const,
              reason: "backup_restore_failed" as const,
              detail: "rclone exited 1",
              updatedAtMs: 0,
            }),
          restartAttemptedAt: { get: Effect.undefined, set: () => Effect.void },
          background: (effect) => Effect.forkScoped(effect).pipe(Effect.asVoid),
        });

        const wake = yield* Effect.forkChild(waker.awaitReady(TARGET, LONG_WAIT));
        yield* TestClock.adjust(SandboxWake.SERVER_ANSWER_TIMEOUT);
        expect(yield* Fiber.join(wake)).toEqual({
          status: "failed",
          reason: "backup_restore_failed",
        });
        expect(restarts).toBe(0);
      }),
  );

  it.effect(
    "does not reboot when backup restore is still actively heartbeating after the wait extension",
    () =>
      Effect.gen(function* () {
        let restarts = 0;
        const waker = SandboxWake.makeSandboxWaker<Scope.Scope>({
          run: () => Effect.void,
          ensureUnlinked: () => Effect.succeed({ status: "unavailable" as const }),
          restart: () => Effect.sync(() => void (restarts += 1)),
          serverAnswers: () => Effect.succeed("not_ready" as const),
          probeBootPhase: () =>
            Clock.currentTimeMillis.pipe(
              Effect.map((updatedAtMs) => ({ phase: "restoring" as const, updatedAtMs })),
            ),
          restartAttemptedAt: { get: Effect.undefined, set: () => Effect.void },
          background: (effect) => Effect.forkScoped(effect).pipe(Effect.asVoid),
        });

        const wake = yield* Effect.forkChild(waker.awaitReady(TARGET, Duration.minutes(3)));
        yield* TestClock.adjust(SandboxWake.SERVER_ANSWER_TIMEOUT);
        yield* TestClock.adjust(Duration.seconds(60));
        expect(yield* Fiber.join(wake)).toEqual({ status: "failed", reason: "timed_out" });
        expect(restarts).toBe(0);
      }),
  );

  it.effect("restarts the sandbox when boot phase reports server_crashed", () =>
    Effect.gen(function* () {
      let restarts = 0;
      let serverUp = false;
      const waker = SandboxWake.makeSandboxWaker<Scope.Scope>({
        run: () => Effect.void,
        ensureUnlinked: () => Effect.succeed({ status: "unavailable" as const }),
        restart: () =>
          Effect.sync(() => {
            restarts += 1;
            serverUp = true;
          }),
        serverAnswers: () =>
          Effect.sync((): SandboxWake.SandboxServerProbe => (serverUp ? "ready" : "not_ready")),
        probeBootPhase: () =>
          Effect.succeed({
            phase: "failed" as const,
            reason: "server_crashed" as const,
            detail: "t3 exited 1",
            updatedAtMs: 0,
          }),
        restartAttemptedAt: { get: Effect.undefined, set: () => Effect.void },
        background: (effect) => Effect.forkScoped(effect).pipe(Effect.asVoid),
      });

      const wake = yield* Effect.forkChild(waker.awaitReady(TARGET, LONG_WAIT));
      yield* TestClock.adjust(SandboxWake.SERVER_ANSWER_TIMEOUT);
      expect(yield* Fiber.join(wake)).toEqual({ status: "ready" });
      expect(restarts).toBe(1);
    }),
  );

  it.effect("fails fast without restarting when the endpoint answers for another environment", () =>
    Effect.gen(function* () {
      let restarts = 0;
      const waker = SandboxWake.makeSandboxWaker<Scope.Scope>({
        run: () => Effect.void,
        ensureUnlinked: () => Effect.succeed({ status: "unavailable" as const }),
        restart: () => Effect.sync(() => void (restarts += 1)),
        serverAnswers: () => Effect.succeed("mismatch" as const),
        restartAttemptedAt: { get: Effect.undefined, set: () => Effect.void },
        background: (effect) => Effect.forkScoped(effect).pipe(Effect.asVoid),
      });

      expect(yield* waker.awaitReady(TARGET, LONG_WAIT)).toEqual({
        status: "failed",
        reason: "wake_failed",
      });
      expect(restarts).toBe(0);
    }),
  );
});

describe("SandboxWake.serverAnswers", () => {
  const answers = (response: () => Response) => {
    const seenUrls: Array<string> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        seenUrls.push(request.url);
        return HttpClientResponse.fromWeb(request, response());
      }),
    );
    return SandboxWake.serverAnswers(TARGET).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.map((answered) => ({ answered, seenUrls })),
    );
  };
  const descriptor = (environmentId: string) =>
    Response.json({
      environmentId,
      label: "Sandbox",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: {},
    });

  it.effect("counts only the sandbox's own server behind its endpoint", () =>
    Effect.gen(function* () {
      expect(yield* answers(() => descriptor(TARGET.environmentId))).toEqual({
        answered: "ready",
        seenUrls: ["https://env.example.test/.well-known/t3/environment"],
      });
      expect((yield* answers(() => descriptor("env-other"))).answered).toBe("mismatch");
      expect(
        (yield* answers(() => new Response("error code: 1033", { status: 530 }))).answered,
      ).toBe("not_ready");
    }),
  );
});
