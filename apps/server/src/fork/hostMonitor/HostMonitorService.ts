import type { GetHostMonitorSnapshotInput, GetHostMonitorSnapshotResult } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";

import { makeLinuxSampler, resolveLinuxHostInfo } from "./hostMonitor.linux.ts";
import {
  initialHostMonitorState,
  reduceHostMonitorSample,
  type RawHostSample,
} from "./hostMonitor.logic.ts";

export const SAMPLE_INTERVAL_MS = 3_000;
const UNSUPPORTED_REASON = "System monitor is only supported on Linux hosts.";

export interface HostMonitorShape {
  readonly getSnapshot: (
    input: GetHostMonitorSnapshotInput,
  ) => Effect.Effect<GetHostMonitorSnapshotResult>;
}

export class HostMonitorService extends Context.Service<HostMonitorService, HostMonitorShape>()(
  "t3/fork/hostMonitor/HostMonitorService",
) {}

const unavailable: HostMonitorShape = {
  getSnapshot: () => Effect.succeed({ kind: "unavailable", reason: UNSUPPORTED_REASON }),
};

/** Samples on a fixed spacing from one scoped fiber; requests only read the latest state. */
export const makeWithSampler = Effect.fn("HostMonitorService.make")(function* (options: {
  readonly sample: Effect.Effect<RawHostSample>;
  readonly serverPid: number;
}) {
  const state = yield* Ref.make(initialHostMonitorState);
  const sampleOnce = Effect.gen(function* () {
    const raw = yield* options.sample;
    const nowEpochMs = yield* Clock.currentTimeMillis;
    yield* Ref.update(state, (previous) =>
      reduceHostMonitorSample(previous, raw, {
        nowEpochMs,
        sampleIntervalMs: SAMPLE_INTERVAL_MS,
        serverPid: options.serverPid,
      }),
    );
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Host monitor sample failed", { cause })));
  // The sampler runs every few seconds for the server lifetime, so it stays out of traces.
  yield* sampleOnce.pipe(
    Effect.repeat(Schedule.spaced(`${SAMPLE_INTERVAL_MS} millis`)),
    Effect.withTracerEnabled(false),
    Effect.forkScoped,
  );

  const getSnapshot: HostMonitorShape["getSnapshot"] = (input) =>
    Ref.get(state).pipe(
      Effect.map((current): GetHostMonitorSnapshotResult => {
        if (current.snapshot === null) return { kind: "warmingUp" };
        if (input.sinceVersion === current.snapshot.version) {
          return { kind: "unchanged", version: current.snapshot.version };
        }
        return { kind: "snapshot", snapshot: current.snapshot };
      }),
    );

  return HostMonitorService.of({ getSnapshot });
});

const make = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") {
    return HostMonitorService.of(unavailable);
  }
  const info = yield* resolveLinuxHostInfo();
  return yield* makeWithSampler({
    sample: yield* makeLinuxSampler(info),
    serverPid: process.pid,
  });
});

export const layer = Layer.effect(HostMonitorService, make);

/** Server test layers that do not build this service still answer, as an unavailable host. */
export const orUnavailable = Effect.serviceOption(HostMonitorService).pipe(
  Effect.map(Option.getOrElse(() => HostMonitorService.of(unavailable))),
);
