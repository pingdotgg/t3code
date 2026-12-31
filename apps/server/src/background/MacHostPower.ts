import type { HostPowerSnapshot } from "@t3tools/contracts/background";
import type { ResolvedBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

type Signal = "onBattery" | "locked" | "lowPowerMode";
const probes = {
  onBattery: ["/usr/bin/pmset", "-g", "batt"],
  lowPowerMode: ["/usr/bin/pmset", "-g", "live"],
  locked: ["/usr/sbin/ioreg", "-r", "-n", "Root", "-d", "1"],
} as const;

export type Reader = (signal: Signal) => Effect.Effect<string, "command">;

export const makeReader = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return (signal: Signal) =>
    Effect.gen(function* () {
      const [path, ...args] = probes[signal];
      const child = yield* spawner.spawn(
        ChildProcess.make(path, args, {
          stdin: "ignore",
          stderr: "ignore",
          killSignal: "SIGKILL",
        }),
      );
      const output = yield* child.stdout.pipe(
        Stream.mapError(() => "read"),
        Stream.limitBytes(512 * 1024, () => Stream.fail("overflow")),
        Stream.decodeText(),
        Stream.mkString,
      );
      if ((yield* child.exitCode) !== 0) return yield* Effect.fail("exit");
      return output;
    }).pipe(
      Effect.scoped,
      Effect.mapError(() => "command" as const),
    );
});

function parse(signal: Signal, output: string): HostPowerSnapshot["locked"] {
  switch (signal) {
    case "onBattery": {
      const source = /^Now drawing from '(AC|Battery) Power'[ \t]*(?:\r?\n|$)/.exec(output)?.[1];
      return source === "Battery" ? "true" : source === "AC" ? "false" : "unknown";
    }
    case "lowPowerMode": {
      const mode = /^[ \t]*lowpowermode[ \t]+([01])[ \t]*$/m.exec(output)?.[1];
      return mode === "1" ? "true" : mode === "0" ? "false" : "unknown";
    }
    case "locked": {
      const locked = /^[ \t]*"IOConsoleLocked" = (Yes|No)[ \t]*$/m.exec(output)?.[1];
      return locked === "Yes" ? "true" : locked === "No" ? "false" : "unknown";
    }
  }
}

export const makeSampler = Effect.fn("MacHostPower.makeSampler")(function* (
  read: Reader,
  report: (power: HostPowerSnapshot, sequence: number) => Effect.Effect<void>,
) {
  const mutex = yield* Semaphore.make(1);
  let previous: { key: string; power: HostPowerSnapshot } | undefined;
  // Order local samples independently of the wall clock, just like desktop frames.
  let sequence = 0;
  const lastWarning = new Map<Signal, number>();

  const probe = (signal: Signal, enabled: boolean, now: number) => {
    if (!enabled) return Effect.succeed("unknown" as const);
    return read(signal).pipe(
      Effect.timeout("1500 millis"),
      Effect.flatMap((output) => {
        const value = parse(signal, output);
        return value === "unknown" ? Effect.fail("format" as const) : Effect.succeed(value);
      }),
      Effect.catch((error) => {
        const last = lastWarning.get(signal);
        if (last !== undefined && now >= last && now - last < 300_000)
          return Effect.succeed("unknown" as const);
        lastWarning.set(signal, now);
        return Effect.logWarning("Host power signal unavailable", {
          signal,
          reason: typeof error === "string" ? error : "timeout",
        }).pipe(Effect.as("unknown" as const));
      }),
    );
  };

  return (settings: ResolvedBackgroundActivitySettings, active: boolean) =>
    mutex.withPermit(
      Effect.gen(function* () {
        const { pauseWhenOnBattery, pauseWhenHostLocked, pauseWhenHostLowPower } = settings;
        const key = [pauseWhenOnBattery, pauseWhenHostLocked, pauseWhenHostLowPower].join();
        const now = yield* Clock.currentTimeMillis;
        const interval = active
          ? settings.hostPowerMonitorActiveInterval
          : settings.hostPowerMonitorIdleInterval;
        if (previous?.key === key) {
          const age = now - DateTime.toEpochMillis(previous.power.updatedAt);
          if (age >= 0 && age < Math.max(5000, Duration.toMillis(interval))) return previous.power;
        }
        const signals = yield* Effect.all(
          {
            onBattery: probe("onBattery", pauseWhenOnBattery, now),
            locked: probe("locked", pauseWhenHostLocked, now),
            lowPowerMode: probe("lowPowerMode", pauseWhenHostLowPower, now),
          },
          { concurrency: "unbounded" },
        );
        const power: HostPowerSnapshot = {
          source: "node-macos-shell",
          ...signals,
          stale: Object.values(signals).every((value) => value === "unknown"),
          suspended: false,
          idle: "unknown",
          idleSeconds: null,
          thermalState: "unknown",
          updatedAt: DateTime.makeUnsafe(now),
        };
        previous = { key, power };
        yield* report(power, ++sequence);
        return power;
      }),
    );
});
