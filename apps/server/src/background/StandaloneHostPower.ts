import type { BackgroundBooleanState, HostPowerSnapshot } from "@t3tools/contracts/background";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ResolvedBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import * as WindowsHostPower from "./windowsHostPower.ts";

type Signal = "onBattery" | "locked" | "lowPowerMode";
interface CommandProbe {
  readonly command: readonly [command: string, ...args: ReadonlyArray<string>];
  readonly parse: (output: string) => BackgroundBooleanState;
}
interface Host {
  readonly source: HostPowerSnapshot["source"];
  /** Windows answers in process; the others run a command. */
  readonly probes: Record<Signal, CommandProbe | (() => BackgroundBooleanState)>;
}

const isTrue = (value: boolean) => (value ? "true" : "false");

const mac: Host = {
  source: "node-macos-shell",
  probes: {
    onBattery: {
      command: ["/usr/bin/pmset", "-g", "batt"],
      parse: (output) => {
        const source = /^Now drawing from '(AC|Battery) Power'/.exec(output)?.[1];
        return source === undefined ? "unknown" : isTrue(source === "Battery");
      },
    },
    lowPowerMode: {
      command: ["/usr/bin/pmset", "-g", "live"],
      // Macs with High Power Mode print `powermode` (1 is low, 2 is high) instead of
      // `lowpowermode`. Macs without Low Power Mode print neither.
      parse: (output) =>
        output.includes("Currently in use:")
          ? isTrue(/^\s*(?:low)?powermode\s+1\s*$/m.test(output))
          : "unknown",
    },
    locked: {
      command: ["/usr/sbin/ioreg", "-r", "-n", "Root", "-d", "1"],
      parse: (output) => {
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
        return isTrue(
          session !== undefined &&
            (consoleLocked === "Yes" || session.includes('"CGSSessionScreenIsLocked"=Yes')),
        );
      },
    },
  },
};

const sh = (script: string) => ["/bin/sh", "-c", script] as const;

const linux: Host = {
  source: "node-linux",
  probes: {
    onBattery: {
      command: sh(
        "cd /sys/class/power_supply && grep -s . */type */online */status */scope; exit 0",
      ),
      parse: (output) => {
        const has = (pattern: RegExp) =>
          [...output.matchAll(pattern)].some(
            // Mice and headsets report their own battery with this scope.
            ([, supply]) => !output.includes(`${supply}/scope:Device`),
          );
        return isTrue(has(/^(.+)\/status:Discharging$/gm) && !has(/^(.+)\/online:[1-9]/gm));
      },
    },
    lowPowerMode: {
      command: sh(`for name in org.freedesktop.UPower.PowerProfiles net.hadess.PowerProfiles; do
  busctl --system --auto-start=no get-property "$name" "/$(echo "$name" | tr . /)" "$name" ActiveProfile 2>/dev/null && exit
done
cat /sys/firmware/acpi/platform_profile 2>/dev/null; exit 0`),
      parse: (output) => isTrue(/^(?:s "power-saver"|low-power)$/m.test(output)),
    },
    locked: {
      // A headless user has no display session and counts as unlocked.
      command: sh(`session=$(loginctl show-user "$(id -u)" -p Display --value 2>/dev/null)
[ -z "$session" ] || loginctl show-session "$session" -p LockedHint --value`),
      parse: (output) => isTrue(output.trim() === "yes"),
    },
  },
};

export const currentHost = Effect.gen(function* (): Effect.fn.Return<Host | undefined> {
  switch (yield* HostProcess.Platform) {
    case "darwin":
      return mac;
    case "linux":
      return linux;
    case "win32": {
      const binding = yield* WindowsHostPower.NativeBinding;
      return {
        source: "node-windows",
        probes: {
          onBattery: () => WindowsHostPower.readOnBattery(binding),
          lowPowerMode: () => WindowsHostPower.readBatterySaver(binding),
          locked: () => WindowsHostPower.readLocked(binding),
        },
      };
    }
    default:
      return undefined;
  }
});

export const makeSampler = Effect.fn("StandaloneHostPower.makeSampler")(function* (
  host: Host,
  report: (power: HostPowerSnapshot, sequence: number) => Effect.Effect<void>,
) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const scope = yield* Scope.Scope;
  const mutex = yield* Semaphore.make(1);
  let latest: { key: string; power: HostPowerSnapshot } | undefined;
  let refreshing = false;
  // Order local samples independently of the wall clock, just like desktop frames.
  let sequence = 0;
  const unavailable = new Set<Signal>();

  const read = (target: Host["probes"][Signal]) => {
    if (typeof target === "function") {
      return Effect.sync(() => ({ value: target(), reason: "native" }));
    }
    const [command, ...args] = target.command;
    return processRunner
      .run({ command, args, timeout: "1500 millis", maxOutputBytes: 512 * 1024 })
      .pipe(
        Effect.map(({ code, stdout }) =>
          code === 0
            ? { value: target.parse(stdout), reason: "format" }
            : { value: "unknown" as const, reason: "exit" },
        ),
        Effect.catch((error) => Effect.succeed({ value: "unknown" as const, reason: error._tag })),
      );
  };

  const probe = Effect.fn("StandaloneHostPower.probe")(function* (
    signal: Signal,
    enabled: boolean,
  ) {
    if (!enabled) return "unknown";
    const { value, reason } = yield* read(host.probes[signal]);
    if (value !== "unknown") {
      unavailable.delete(signal);
    } else if (!unavailable.has(signal)) {
      unavailable.add(signal);
      yield* Effect.logWarning("Host power signal unavailable", { signal, reason });
    }
    return value;
  });

  const refresh = Effect.fn("StandaloneHostPower.refresh")(function* (
    settings: ResolvedBackgroundActivitySettings,
    key: string,
  ) {
    const updatedAt = yield* DateTime.now;
    const signals = yield* Effect.all(
      {
        onBattery: probe("onBattery", settings.pauseWhenOnBattery),
        locked: probe("locked", settings.pauseWhenHostLocked),
        lowPowerMode: probe("lowPowerMode", settings.pauseWhenHostLowPower),
      },
      { concurrency: "unbounded" },
    );
    const power: HostPowerSnapshot = {
      source: host.source,
      ...signals,
      stale: Object.values(signals).every((value) => value === "unknown"),
      suspended: false,
      idle: "unknown",
      idleSeconds: null,
      thermalState: "unknown",
      updatedAt,
    };
    latest = { key, power };
    yield* report(power, ++sequence);
    return power;
  });

  return Effect.fnUntraced(function* (
    settings: ResolvedBackgroundActivitySettings,
    active: boolean,
  ) {
    const { pauseWhenOnBattery, pauseWhenHostLocked, pauseWhenHostLowPower } = settings;
    const key = [pauseWhenOnBattery, pauseWhenHostLocked, pauseWhenHostLowPower].join();
    const current = latest;
    // Only the first decision after a start or a settings change has nothing to go by.
    if (current?.key !== key) {
      return yield* Effect.suspend(() =>
        latest?.key === key ? Effect.succeed(latest.power) : refresh(settings, key),
      ).pipe(mutex.withPermit);
    }
    const interval = active
      ? settings.hostPowerMonitorActiveInterval
      : settings.hostPowerMonitorIdleInterval;
    const age = (yield* Clock.currentTimeMillis) - DateTime.toEpochMillis(current.power.updatedAt);
    if (!refreshing && (age < 0 || age >= Math.max(5000, Duration.toMillis(interval)))) {
      refreshing = true;
      yield* refresh(settings, key).pipe(
        mutex.withPermit,
        Effect.ensuring(Effect.sync(() => (refreshing = false))),
        Effect.forkIn(scope),
      );
    }
    return current.power;
  });
});
