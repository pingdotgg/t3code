import { describe, expect, it } from "@effect/vitest";
import type { DesktopHostTelemetrySnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundPolicy from "./BackgroundPolicy.ts";
import * as HostPowerMonitor from "./HostPowerMonitor.ts";

describe("HostPowerMonitor", () => {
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
          [frame(1, -1, "true"), "true", false, false], // First sample predates initialization.
          [frame(2, -60_000, "false"), "false", false, true], // The corrected clock reads earlier.
          [frame(1, 500, "true"), "false", false, true], // A genuinely older sequence.
          [frame(2, -60_000, "false", true), "false", true, true], // Receiver's stale marker.
          [frame(2, -60_000, "false"), "false", true, true], // Replay doesn't undo staleness.
          [frame(3, -59_000, "true"), "true", false, false], // Next real sample refreshes it.
        ] as const,
        ([frame, locked, stale, shouldRun]) =>
          Effect.gen(function* () {
            return {
              frame,
              locked,
              stale,
              shouldRun,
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
      const monitorLayer = HostPowerMonitor.layer.pipe(
        Layer.provide(DesktopTelemetryReceiver.layerTest({ changes })),
      );
      const policyLayer = BackgroundPolicy.layer.pipe(
        Layer.provideMerge(Layer.merge(monitorLayer, ServerSettings.layerTest())),
      );

      yield* Effect.gen(function* () {
        const monitor = yield* HostPowerMonitor.HostPowerMonitor;
        const policy = yield* BackgroundPolicy.BackgroundPolicy;
        for (const update of updates) {
          yield* Deferred.succeed(update.send, undefined);
          yield* Deferred.await(update.handled);
          expect(yield* monitor.snapshot, "sequence " + update.frame.sequence).toMatchObject({
            locked: update.locked,
            stale: update.stale,
          });
          expect(yield* policy.shouldRunHostWork).toBe(update.shouldRun);
        }
      }).pipe(Effect.provide(policyLayer));
    }),
  );

  it.effect("keeps the desktop sequence when a report only supplies a timestamp", () =>
    Effect.gen(function* () {
      const desktopPower = {
        source: "electron-main",
        idle: "false",
        idleSeconds: 0,
        locked: "true",
        suspended: false,
        onBattery: "false",
        lowPowerMode: "unknown",
        thermalState: "nominal",
        stale: false,
        updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"),
      } as const;
      const monitor = yield* HostPowerMonitor.make(desktopPower, 10);
      const laterReport = {
        ...desktopPower,
        locked: "false",
        updatedAt: DateTime.makeUnsafe("2026-06-17T12:01:00.000Z"),
      } as const;
      yield* monitor.report(laterReport);
      yield* monitor.report(desktopPower);
      yield* monitor.report({ ...desktopPower, stale: true }, 10);
      yield* monitor.report({ ...laterReport, locked: "true" }, 9);
      expect(yield* monitor.snapshot).toEqual(laterReport);

      yield* monitor.report(desktopPower, 11);
      expect(yield* monitor.snapshot).toEqual(desktopPower);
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
