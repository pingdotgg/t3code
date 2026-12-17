import { describe, expect, it } from "@effect/vitest";
import type { DesktopHostTelemetrySnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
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
      const monitorLayer = HostPowerMonitor.layer.pipe(
        Layer.provide(DesktopTelemetryReceiver.layerTest({ changes })),
      );
      yield* Effect.gen(function* () {
        const monitor = yield* HostPowerMonitor.HostPowerMonitor;
        for (const update of updates) {
          yield* Deferred.succeed(update.send, undefined);
          yield* Deferred.await(update.handled);
          expect(yield* monitor.snapshot, "sequence " + update.frame.sequence).toMatchObject({
            locked: update.locked,
            stale: update.stale,
          });
        }
      }).pipe(Effect.provide(monitorLayer));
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

  it.effect("ignores host power reports older than the latest accepted snapshot", () =>
    Effect.gen(function* () {
      const initial = {
        source: "electron-main",
        idle: "false",
        idleSeconds: 0,
        locked: "false",
        suspended: false,
        onBattery: "false",
        lowPowerMode: "false",
        thermalState: "nominal",
        stale: false,
        updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"),
      } as const;
      const monitor = yield* HostPowerMonitor.make(initial);
      const latestAt = DateTime.makeUnsafe("2026-06-17T12:00:02.000Z");
      yield* monitor.report({
        ...initial,
        locked: "true",
        updatedAt: latestAt,
      });
      yield* monitor.report({
        ...initial,
        updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:01.000Z"),
      });

      const snapshot = yield* monitor.snapshot;
      expect(snapshot.locked).toBe("true");
      expect(DateTime.toEpochMillis(snapshot.updatedAt)).toBe(DateTime.toEpochMillis(latestAt));
    }),
  );

  it.effect(
    "subscribes before reading the desktop snapshot so concurrent power updates survive",
    () =>
      Effect.gen(function* () {
        const sampledAt = DateTime.makeUnsafe("2026-06-17T12:00:00.000Z");
        const initial: DesktopHostTelemetrySnapshot = {
          version: 1,
          type: "desktopTelemetry",
          sequence: 1,
          sampledAtUnixMs: DateTime.toEpochMillis(sampledAt),
          electronPid: 100,
          power: {
            source: "electron-main",
            idle: "false",
            idleSeconds: 0,
            locked: "false",
            suspended: false,
            onBattery: "false",
            lowPowerMode: "unknown",
            thermalState: "nominal",
            stale: false,
            updatedAt: sampledAt,
          },
          speedLimitPercent: Option.none(),
          electronProcesses: [],
        };
        const updated: DesktopHostTelemetrySnapshot = {
          ...initial,
          sequence: 2,
          power: {
            ...initial.power,
            onBattery: "true",
            updatedAt: DateTime.makeUnsafe("2026-06-17T12:00:01.000Z"),
          },
        };
        const desktopChanges = yield* PubSub.sliding<DesktopHostTelemetrySnapshot>(1);
        const changeApplied = yield* Deferred.make<void>();
        const layerReceiver = DesktopTelemetryReceiver.layerTest({
          latest: Effect.succeedSome(initial),
          changes: Stream.empty,
          subscribe: Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(desktopChanges);
            yield* PubSub.publish(desktopChanges, updated);
            return {
              latest: Option.some(initial),
              changes: Stream.fromSubscription(subscription).pipe(
                Stream.take(1),
                Stream.ensuring(Deferred.succeed(changeApplied, undefined)),
              ),
            };
          }),
        });
        const layer = HostPowerMonitor.layer.pipe(Layer.provide(layerReceiver));

        yield* Effect.gen(function* () {
          const monitor = yield* HostPowerMonitor.HostPowerMonitor;
          yield* Deferred.await(changeApplied);
          expect((yield* monitor.snapshot).onBattery).toBe("true");
        }).pipe(Effect.provide(layer));
      }),
  );
});
