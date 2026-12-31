import type { HostPowerSnapshot } from "@t3tools/contracts/background";
import type { ResolvedBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";

type Signal = "onBattery" | "locked" | "lowPowerMode";
const probes = {
  onBattery: ["/usr/bin/pmset", "-g", "batt"],
  lowPowerMode: ["/usr/bin/pmset", "-g", "live"],
  locked: ["/usr/sbin/ioreg", "-r", "-n", "Root", "-d", "1"],
} as const;

function parse(signal: Signal, output: string): HostPowerSnapshot["locked"] {
  switch (signal) {
    case "onBattery": {
      const source = /^Now drawing from '(AC|Battery) Power'/.exec(output)?.[1];
      return source === "Battery" ? "true" : source === "AC" ? "false" : "unknown";
    }
    case "lowPowerMode": {
      if (!output.includes("Currently in use:")) return "unknown";
      // Macs with High Power Mode print `powermode` (1 is low, 2 is high) instead of
      // `lowpowermode`. Macs without Low Power Mode print neither.
      return /^\s*(?:low)?powermode\s+1\s*$/m.test(output) ? "true" : "false";
    }
    case "locked": {
      const consoleLocked = /^\s*"IOConsoleLocked" = (Yes|No)\s*$/m.exec(output)?.[1];
      if (consoleLocked === undefined) return "unknown";
      // IOConsoleLocked is also Yes when nobody is logged in at the console, and can stay No
      // for a locked session after hibernation, so the console session decides.
      const session = /^\s*"IOConsoleUsers" = (.*)$/m
        .exec(output)?.[1]
        ?.split("},{")
        .find(
          (user) =>
            user.includes('"kCGSSessionOnConsoleKey"=Yes') &&
            user.includes('"kCGSessionLoginDoneKey"=Yes'),
        );
      if (session === undefined) return "false";
      return consoleLocked === "Yes" || session.includes('"CGSSessionScreenIsLocked"=Yes')
        ? "true"
        : "false";
    }
  }
}

export const makeSampler = Effect.fn("MacHostPower.makeSampler")(function* (
  report: (power: HostPowerSnapshot, sequence: number) => Effect.Effect<void>,
) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const mutex = yield* Semaphore.make(1);
  let previous: { key: string; power: HostPowerSnapshot } | undefined;
  // Order local samples independently of the wall clock, just like desktop frames.
  let sequence = 0;
  const unavailable = new Set<Signal>();

  const probe = Effect.fn("MacHostPower.probe")(function* (signal: Signal, enabled: boolean) {
    if (!enabled) return "unknown";
    const [command, ...args] = probes[signal];
    const { value, reason } = yield* processRunner
      .run({ command, args, timeout: "1500 millis", maxOutputBytes: 512 * 1024 })
      .pipe(
        Effect.map(({ code, stdout }) =>
          code === 0
            ? { value: parse(signal, stdout), reason: "format" }
            : { value: "unknown" as const, reason: "exit" },
        ),
        Effect.catch((error) => Effect.succeed({ value: "unknown" as const, reason: error._tag })),
      );
    if (value !== "unknown") {
      unavailable.delete(signal);
    } else if (!unavailable.has(signal)) {
      unavailable.add(signal);
      yield* Effect.logWarning("Host power signal unavailable", { signal, reason });
    }
    return value;
  });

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
            onBattery: probe("onBattery", pauseWhenOnBattery),
            locked: probe("locked", pauseWhenHostLocked),
            lowPowerMode: probe("lowPowerMode", pauseWhenHostLowPower),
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
