import { describe, expect, it } from "@effect/vitest";
import type { DesktopHostTelemetrySnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getBackgroundActivityPresetSettings } from "@t3tools/shared/backgroundActivitySettings";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HostPowerMonitor from "./HostPowerMonitor.ts";
import type * as MacHostPower from "./MacHostPower.ts";

describe("HostPowerMonitor", () => {
  it.effect("shares standalone Mac samples and drops unavailable fields on refresh", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      let battery = "AC";
      let locked = "No";
      let low = "0";
      const read: MacHostPower.Reader = (signal) =>
        Effect.suspend(() => {
          calls.push(signal);
          if (signal === "onBattery") {
            if (battery === "timeout") return Effect.never;
            if (battery === "error") return Effect.fail("command" as const);
            return Effect.succeed(
              `Now drawing from '${battery} Power'\n -InternalBattery-0 99%; charging`,
            );
          }
          return Effect.succeed(
            signal === "locked"
              ? `      "IOConsoleLocked" = ${locked}\n`
              : ` lowpowermode   ${low}\n`,
          );
        });
      const settings = getBackgroundActivityPresetSettings("battery-saver");
      yield* Effect.gen(function* () {
        const monitor = yield* HostPowerMonitor.HostPowerMonitor;
        if (!monitor.sample) throw new Error("missing sampler");
        const readPower = monitor.sample;
        const sample = (active = true) => readPower(settings, active);
        yield* monitor.sample(
          {
            ...settings,
            pauseWhenOnBattery: false,
            pauseWhenHostLowPower: false,
            pauseWhenHostLocked: false,
          },
          false,
        );
        expect(calls).toHaveLength(0);
        const results = yield* Effect.all([sample(), sample(), sample()], {
          concurrency: "unbounded",
        });
        expect(results[0]).toMatchObject({
          source: "node-macos-shell",
          onBattery: "false",
          locked: "false",
          lowPowerMode: "false",
          stale: false,
        });
        expect(calls).toHaveLength(3);
        battery = "Battery";
        yield* TestClock.adjust("60 seconds");
        expect((yield* sample(false)).onBattery).toBe("false");
        expect((yield* sample()).onBattery).toBe("true");
        battery = "error";
        locked = "Yes";
        low = "1";
        yield* TestClock.adjust("60 seconds");
        expect(yield* sample()).toMatchObject({
          onBattery: "unknown",
          locked: "true",
          lowPowerMode: "true",
          stale: false,
        });
        locked = "missing";
        low = "10";
        battery = "timeout";
        yield* TestClock.adjust("60 seconds");
        const pending = yield* sample().pipe(Effect.forkChild);
        yield* TestClock.adjust("1500 millis");
        expect(yield* Fiber.join(pending)).toMatchObject({
          onBattery: "unknown",
          locked: "unknown",
          lowPowerMode: "unknown",
          stale: true,
        });
        expect((yield* sample()).stale).toBe(true);
        expect(calls).toHaveLength(12);
        battery = "AC";
        locked = "No";
        low = "0";
        yield* TestClock.setTime(1000);
        expect(yield* sample()).toMatchObject({
          onBattery: "false",
          locked: "false",
          lowPowerMode: "false",
          stale: false,
        });
        expect(yield* monitor.snapshot).toEqual(yield* sample());
      }).pipe(
        Effect.provide(
          HostPowerMonitor.layerForHost(undefined, read).pipe(
            Layer.provide(DesktopTelemetryReceiver.layerTest()),
            Layer.provide(NodeServices.layer),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
    }),
  );

  it.effect("keeps the unknown host on other standalone platforms", () =>
    Effect.gen(function* () {
      const monitor = yield* HostPowerMonitor.HostPowerMonitor;
      expect(monitor.sample).toBeUndefined();
      expect((yield* monitor.snapshot).stale).toBe(true);
    }).pipe(
      Effect.provide(
        HostPowerMonitor.layerForHost(undefined, () => Effect.die("unexpected probe")).pipe(
          Layer.provide(DesktopTelemetryReceiver.layerTest()),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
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
      const monitorLayer = HostPowerMonitor.layerForHost(3, () =>
        Effect.die("unexpected probe"),
      ).pipe(
        Layer.provide(NodeServices.layer),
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
