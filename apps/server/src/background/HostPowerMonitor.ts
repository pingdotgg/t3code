import type { HostPowerSnapshot } from "@t3tools/contracts/background";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { ResolvedBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as MacHostPower from "./MacHostPower.ts";

export class HostPowerMonitor extends Context.Service<
  HostPowerMonitor,
  {
    /** Only standalone hosts need a demand-driven sample. Desktop snapshots are pushed. */
    readonly sample?: (
      settings: ResolvedBackgroundActivitySettings,
      active: boolean,
    ) => Effect.Effect<HostPowerSnapshot>;
    readonly snapshot: Effect.Effect<HostPowerSnapshot>;
    readonly report: (snapshot: HostPowerSnapshot, sequence?: number) => Effect.Effect<void>;
    readonly streamChanges: Stream.Stream<HostPowerSnapshot>;
  }
>()("t3/background/HostPowerMonitor") {}

const makeUnknownSnapshot = (
  source: HostPowerSnapshot["source"],
  updatedAt: HostPowerSnapshot["updatedAt"],
): HostPowerSnapshot => ({
  source,
  idle: "unknown",
  idleSeconds: null,
  locked: "unknown",
  suspended: false,
  onBattery: "unknown",
  lowPowerMode: "unknown",
  thermalState: "unknown",
  stale: true,
  updatedAt,
});

function samePowerState(left: HostPowerSnapshot, right: HostPowerSnapshot): boolean {
  return (
    left.source === right.source &&
    left.idle === right.idle &&
    left.locked === right.locked &&
    left.suspended === right.suspended &&
    left.onBattery === right.onBattery &&
    left.lowPowerMode === right.lowPowerMode &&
    left.thermalState === right.thermalState &&
    left.stale === right.stale
  );
}

export const make = Effect.fn("background.hostPower.make")(function* (
  initialSnapshot?: HostPowerSnapshot,
  initialSequence?: number,
) {
  const initial = initialSnapshot ?? makeUnknownSnapshot("unknown", yield* DateTime.now);
  const latestRef = yield* Ref.make({ power: initial, sequence: initialSequence });
  const changes = yield* PubSub.sliding<HostPowerSnapshot>(1);

  const report: HostPowerMonitor["Service"]["report"] = (snapshot, sequence) =>
    Ref.modify(latestRef, (current) => {
      if (sequence === undefined) {
        if (DateTime.isLessThan(snapshot.updatedAt, current.power.updatedAt)) {
          return [Option.none<HostPowerSnapshot>(), current] as const;
        }
      } else if (current.sequence !== undefined) {
        // Desktop samples are ordered independently of wall time. The receiver
        // reuses the last sequence and timestamp when it marks a sample stale.
        if (
          sequence < current.sequence ||
          (sequence === current.sequence &&
            (!snapshot.stale || !DateTime.Equivalence(snapshot.updatedAt, current.power.updatedAt)))
        ) {
          return [Option.none<HostPowerSnapshot>(), current] as const;
        }
      }
      return [
        samePowerState(current.power, snapshot) ? Option.none() : Option.some(snapshot),
        { power: snapshot, sequence: sequence ?? current.sequence },
      ] as const;
    }).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (next) => PubSub.publish(changes, next),
        }),
      ),
      Effect.asVoid,
    );

  return HostPowerMonitor.of({
    snapshot: Ref.get(latestRef).pipe(Effect.map(({ power }) => power)),
    report,
    streamChanges: Stream.fromPubSub(changes),
  });
});

export const layer = Layer.effect(
  HostPowerMonitor,
  Effect.gen(function* () {
    const desktopTelemetry = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
    const desktopSubscription = yield* desktopTelemetry.subscribe;
    const initial = desktopSubscription.latest;
    const monitor = yield* Option.match(initial, {
      onNone: () => make(),
      onSome: (snapshot) => make(snapshot.power, snapshot.sequence),
    });
    yield* desktopSubscription.changes.pipe(
      Stream.runForEach(({ power, sequence }) => monitor.report(power, sequence)),
      Effect.forkScoped,
    );
    return monitor;
  }),
);

export const layerForHost = (desktopTelemetryFd: number | undefined, read?: MacHostPower.Reader) =>
  Layer.unwrap(
    Effect.gen(function* () {
      if (desktopTelemetryFd !== undefined || (yield* HostProcess.Platform) !== "darwin")
        return layer;
      const monitor = yield* make();
      const sample = yield* MacHostPower.makeSampler(
        read ?? (yield* MacHostPower.makeReader),
        monitor.report,
      );
      return Layer.succeed(HostPowerMonitor, HostPowerMonitor.of({ ...monitor, sample }));
    }),
  );
