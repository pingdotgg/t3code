import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as KeepAwake from "./KeepAwake.ts";

const encode = (text: string) => new TextEncoder().encode(text);

const makeExitedHandle = (exitCode: number, stderr: string, stdout = "") =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout ? Stream.make(encode(stdout)) : Stream.empty,
    stderr: stderr ? Stream.make(encode(stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const makeHoldingHandle = (onHeld?: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(42),
      exitCode: Deferred.await(release),
      exitStatus: Deferred.await(release).pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
      isRunning: Effect.succeed(true),
      kill: () => Deferred.succeed(release, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: Stream.fromEffect((onHeld ?? Effect.void).pipe(Effect.as(encode("\n")))),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });
  });

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

describe("KeepAwake Linux systemd-inhibit handling", () => {
  it.effect(
    "falls back without --no-ask-password on older systemd and remembers it across holds",
    () =>
      Effect.gen(function* () {
        const linuxCommand = KeepAwake.inhibitorCommand("linux", 42, false, {});
        expect(linuxCommand?.command).toBe("systemd-inhibit");
        expect(linuxCommand?.args).toContain("--no-ask-password");
        if (!linuxCommand) throw new Error("Expected Linux inhibitor command");

        const spawned = yield* Queue.unbounded<ReadonlyArray<string>>();
        const held = yield* Queue.unbounded<void>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") throw new Error("Expected standard command");
            expect(command.options.env?.LC_ALL).toBe("C");
            expect(command.options.extendEnv).toBe(true);
            const args = command.args.map(String);
            yield* Queue.offer(spawned, args);
            if (args.includes("--no-ask-password")) {
              return makeExitedHandle(
                1,
                "systemd-inhibit: unrecognized option '--no-ask-password'\n",
              );
            }
            return yield* makeHoldingHandle(Queue.offer(held, undefined).pipe(Effect.asVoid));
          }),
        );

        const noAskPassword = yield* Ref.make(true);
        const hold = yield* KeepAwake.makeInhibitorHold(linuxCommand, noAskPassword).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

        const firstFiber = yield* Effect.forkScoped(hold);
        expect(yield* Queue.take(spawned)).toContain("--no-ask-password");
        expect(yield* Queue.take(spawned)).not.toContain("--no-ask-password");
        yield* Queue.take(held);
        yield* Fiber.interrupt(firstFiber);

        const secondFiber = yield* Effect.forkScoped(hold);
        expect(yield* Queue.take(spawned)).not.toContain("--no-ask-password");
        yield* Queue.take(held);
        yield* Fiber.interrupt(secondFiber);
        expect(yield* Queue.size(spawned)).toBe(0);
      }),
  );

  it.effect(
    "pauses on polkit authorization denial across runs and retries after the setting toggles",
    () =>
      Effect.gen(function* () {
        const linuxCommand = KeepAwake.inhibitorCommand("linux", 42, false, {});
        if (!linuxCommand) throw new Error("Expected Linux inhibitor command");

        const enabled = yield* Queue.unbounded<boolean>();
        const active = yield* Queue.unbounded<boolean>();
        const spawned = yield* Queue.unbounded<ReadonlyArray<string>>();
        const held = yield* Queue.unbounded<void>();
        const allowInhibit = yield* Ref.make(false);

        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") throw new Error("Expected standard command");
            const args = command.args.map(String);
            yield* Queue.offer(spawned, args);
            if (!(yield* Ref.get(allowInhibit))) {
              return makeExitedHandle(
                1,
                "Failed to inhibit: Interactive authentication required.\n",
              );
            }
            return yield* makeHoldingHandle(Queue.offer(held, undefined).pipe(Effect.asVoid));
          }),
        );

        const noAskPassword = yield* Ref.make(true);
        yield* KeepAwake.holdWhileEnabled(
          Stream.fromQueue(enabled),
          Stream.fromQueue(active),
          KeepAwake.makeInhibitorHold(linuxCommand, noAskPassword),
          "60 seconds",
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkScoped,
        );

        // First active run hits polkit denial and must not retry with backoff.
        yield* Queue.offer(enabled, true);
        yield* Queue.offer(active, true);
        expect(yield* Queue.take(spawned)).toContain("--no-ask-password");
        yield* TestClock.adjust("15 minutes");
        expect(yield* Queue.size(spawned)).toBe(0);

        // A later run while the setting stayed on remains paused.
        yield* Queue.offer(active, false);
        yield* TestClock.adjust("120 seconds");
        yield* Queue.offer(active, true);
        yield* TestClock.adjust("15 minutes");
        expect(yield* Queue.size(spawned)).toBe(0);

        // Toggling the setting off and back on checks again.
        yield* Ref.set(allowInhibit, true);
        yield* Queue.offer(enabled, false);
        yield* Queue.offer(enabled, true);
        yield* Queue.offer(active, true);
        expect(yield* Queue.take(spawned)).toContain("--no-ask-password");
        yield* Queue.take(held);
      }),
  );

  it.effect("still retries transient inhibitor exits with backoff", () =>
    Effect.gen(function* () {
      const linuxCommand = KeepAwake.inhibitorCommand("linux", 42, false, {});
      if (!linuxCommand) throw new Error("Expected Linux inhibitor command");

      const attempts = yield* Ref.make(0);
      const spawned = yield* Queue.unbounded<number>();
      const held = yield* Queue.unbounded<void>();

      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const attempt = yield* Ref.updateAndGet(attempts, (n) => n + 1);
          yield* Queue.offer(spawned, attempt);
          if (attempt === 1) {
            return makeExitedHandle(
              1,
              "Failed to inhibit: The operation inhibition has been requested for is already running\n",
            );
          }
          return yield* makeHoldingHandle(Queue.offer(held, undefined).pipe(Effect.asVoid));
        }),
      );

      const noAskPassword = yield* Ref.make(true);
      const hold = yield* KeepAwake.makeInhibitorHold(linuxCommand, noAskPassword).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const fiber = yield* Effect.forkScoped(hold);
      expect(yield* Queue.take(spawned)).toBe(1);
      expect(yield* Queue.size(spawned)).toBe(0);

      yield* TestClock.adjust("5 seconds");
      expect(yield* Queue.take(spawned)).toBe(2);
      yield* Queue.take(held);
      yield* Fiber.interrupt(fiber);
    }),
  );
});
