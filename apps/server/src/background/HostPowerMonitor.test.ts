import { describe, expect, it } from "@effect/vitest";
import type { DesktopHostTelemetrySnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getBackgroundActivityPresetSettings } from "@t3tools/shared/backgroundActivitySettings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as ProcessRunner from "../processRunner.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HostPowerMonitor from "./HostPowerMonitor.ts";

const layerProcessRunner = (stdout: (input: ProcessRunner.ProcessRunInput) => string) =>
  Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (input) =>
      Effect.sync(() => ({
        stdout: stdout(input),
        stderr: "",
        code: ChildProcessSpawner.ExitCode(0),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      })),
  });

describe("HostPowerMonitor", () => {
  it.effect("samples enabled signals on a standalone Mac and drops ones that stop reading", () =>
    Effect.gen(function* () {
      const session = (locked: string) =>
        `"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSessionLoginDoneKey"=Yes${locked}})`;
      let calls = 0;
      let battery = "Now drawing from 'AC Power'\n";
      let live = "Currently in use:\n lowpowermode         0\n";
      let root = `  "IOConsoleLocked" = No\n  ${session("")}\n`;
      const processRunner = layerProcessRunner(({ command, args }) => {
        calls += 1;
        return command.endsWith("ioreg") ? root : args.includes("batt") ? battery : live;
      });
      const settings = getBackgroundActivityPresetSettings("battery-saver");
      yield* Effect.gen(function* () {
        const monitor = yield* HostPowerMonitor.HostPowerMonitor;
        const { sample } = monitor;
        if (!sample) throw new Error("missing sampler");
        // An expired sample still answers at once; the refresh shows up as a change.
        const next = Effect.gen(function* () {
          const before = yield* monitor.snapshot;
          const change = yield* monitor.streamChanges.pipe(
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("60 seconds");
          expect(yield* sample(settings, true)).toEqual(before);
          return Option.getOrThrow(yield* Fiber.join(change));
        });

        const nominal = { onBattery: "false", locked: "false", lowPowerMode: "false" };
        const shared = yield* Effect.all([sample(settings, true), sample(settings, true)], {
          concurrency: "unbounded",
        });
        expect(shared[1]).toMatchObject({ ...nominal, stale: false });
        expect(calls).toBe(3);

        battery = "Now drawing from 'Battery Power'\n";
        live = "Currently in use:\n powermode            1\n";
        root = `  "IOConsoleLocked" = No\n  ${session(',"CGSSessionScreenIsLocked"=Yes')}\n`;
        expect(yield* next).toMatchObject({
          onBattery: "true",
          locked: "true",
          lowPowerMode: "true",
        });

        // High Power Mode, and a headless Mac with nobody logged in.
        battery = "";
        live = "Currently in use:\n powermode            2\n";
        root = `  "IOConsoleLocked" = Yes\n  "IOConsoleUsers" = ()\n`;
        expect(yield* next).toMatchObject({ ...nominal, onBattery: "unknown", stale: false });

        live = "";
        root = "";
        expect((yield* next).stale).toBe(true);
      }).pipe(
        Effect.provide(
          HostPowerMonitor.layerForHost(undefined).pipe(
            Layer.provide(DesktopTelemetryReceiver.layerTest()),
            Layer.provide(processRunner),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
    }),
  );

  it.effect("reads battery, lock and power saver on a standalone Linux host", () =>
    Effect.gen(function* () {
      const supply = (name: string, fields: Record<string, string>) =>
        Object.entries(fields)
          .map(([field, value]) => `${name}/${field}:${value}\n`)
          .join("");
      const mouse = supply("hid-mouse", { status: "Discharging", scope: "Device" });
      const laptop = (online: string) =>
        supply("AC", { online }) + supply("BAT0", { status: "Discharging" });
      const sampleWith = (battery: string, profile: string, locked: string) =>
        Effect.gen(function* () {
          const { sample } = yield* HostPowerMonitor.HostPowerMonitor;
          if (!sample) throw new Error("missing sampler");
          return yield* sample(getBackgroundActivityPresetSettings("battery-saver"), true);
        }).pipe(
          Effect.provide(
            HostPowerMonitor.layerForHost(undefined).pipe(
              Layer.provide(DesktopTelemetryReceiver.layerTest()),
              Layer.provide(
                layerProcessRunner(({ args }) => {
                  const script = args[1] ?? "";
                  if (script.includes("power_supply")) return battery;
                  return script.includes("loginctl") ? locked : profile;
                }),
              ),
            ),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
      expect(yield* sampleWith(laptop("0") + mouse, 's "power-saver"\n', "yes\n")).toMatchObject({
        source: "node-linux",
        onBattery: "true",
        lowPowerMode: "true",
        locked: "true",
      });
      expect(yield* sampleWith(laptop("1"), 's "balanced"\n', "no\n")).toMatchObject({
        onBattery: "false",
        lowPowerMode: "false",
        locked: "false",
      });
      // A headless desktop computer with a wireless mouse.
      expect(yield* sampleWith(mouse, "", "")).toMatchObject({
        onBattery: "false",
        locked: "false",
      });
    }),
  );

  it.effect("follows desktop power frame order when the wall clock goes backward", () =>
    Effect.gen(function* () {
      const now = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"));
      yield* TestClock.setTime(now);
      const frame = (
        sequence: number,
        offset: number,
        locked: "true" | "false",
        stale = false,
      ): DesktopHostTelemetrySnapshot => ({
        version: 1,
        type: "desktopTelemetry",
        sequence,
        sampledAtUnixMs: now + offset,
        electronPid: 1,
        speedLimitPercent: Option.none(),
        electronProcesses: [],
        power: {
          source: "electron-main",
          idle: "false",
          idleSeconds: 0,
          locked,
          suspended: false,
          onBattery: "false",
          lowPowerMode: "unknown",
          thermalState: "nominal",
          stale,
          updatedAt: DateTime.makeUnsafe(now + offset),
        },
      });
      const updates = yield* Effect.forEach(
        [
          [frame(1, -1, "true"), "true", false], // First sample predates initialization.
          [frame(2, -60_000, "false"), "false", false], // The corrected clock reads earlier.
          [frame(1, 500, "true"), "false", false], // A genuinely older sequence.
          [frame(2, -60_000, "false", true), "false", true], // Receiver's stale marker.
          [frame(2, -60_000, "false"), "false", true], // Replay doesn't undo staleness.
          [frame(3, -59_000, "true"), "true", false], // Next real sample refreshes it.
        ] as const,
        ([frame, locked, stale]) =>
          Effect.gen(function* () {
            return {
              frame,
              locked,
              stale,
              send: yield* Deferred.make<void>(),
              handled: yield* Deferred.make<void>(),
            };
          }),
      );
      const changes = Stream.fromIterable(updates).pipe(
        Stream.flatMap(({ frame, send, handled }) =>
          Stream.concat(
            Stream.fromEffect(Deferred.await(send).pipe(Effect.as(frame))),
            Stream.fromEffect(Deferred.succeed(handled, undefined)).pipe(Stream.drain),
          ),
        ),
      );
      const monitorLayer = HostPowerMonitor.layerForHost(3).pipe(
        Layer.provide(
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: () => Effect.die("unexpected probe"),
          }),
        ),
        Layer.provide(DesktopTelemetryReceiver.layerTest({ changes })),
      );
      yield* Effect.gen(function* () {
        const monitor = yield* HostPowerMonitor.HostPowerMonitor;
        expect(monitor.sample).toBeUndefined();
        for (const update of updates) {
          yield* Deferred.succeed(update.send, undefined);
          yield* Deferred.await(update.handled);
          expect(yield* monitor.snapshot, "sequence " + update.frame.sequence).toMatchObject({
            locked: update.locked,
            stale: update.stale,
          });
        }
      }).pipe(Effect.provide(monitorLayer), Effect.provideService(HostProcess.Platform, "darwin"));
    }),
  );

  it.effect("publishes semantic power changes without idle-time heartbeat churn", () =>
    Effect.gen(function* () {
      const monitor = yield* HostPowerMonitor.make();
      const initial = {
        source: "electron-main",
        idle: "false",
        idleSeconds: 0,
        locked: "false",
        suspended: false,
        onBattery: "false",
        lowPowerMode: "unknown",
        thermalState: "nominal",
        stale: false,
        updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"),
      } as const;
      yield* monitor.report(initial);

      const nextChange = yield* Stream.runHead(monitor.streamChanges).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* monitor.report({
        ...initial,
        idleSeconds: 1,
        updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:01.000Z"),
      });
      yield* monitor.report({
        ...initial,
        locked: "true",
        updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:02.000Z"),
      });

      expect(Option.getOrThrow(yield* Fiber.join(nextChange)).locked).toBe("true");
    }),
  );
});
