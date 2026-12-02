import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import * as Tracer from "effect/Tracer";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import { HOST_MONITOR_WS_METHODS } from "@t3tools/contracts";
import {
  HostMonitorService,
  layer,
  makeWithSampler,
  orUnavailable,
  SAMPLE_INTERVAL_MS,
} from "./HostMonitorService.ts";
import type { RawHostSample } from "./hostMonitor.logic.ts";

const sampleWithCpu = (total: number): RawHostSample => ({
  monoMs: total * 30,
  hostname: "host",
  platform: "linux",
  cpuCount: 1,
  cpu: { overall: { idle: total / 2, total }, cores: [] },
  memoryTotalBytes: 100,
  memoryAvailableBytes: 50,
  memoryActiveBytes: null,
  memoryCacheBytes: null,
  mounts: [],
  disk: null,
  processes: [],
});

describe("HostMonitorService", () => {
  it.effect("warms up, then serves snapshots and unchanged answers by version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const samples = yield* Ref.make(0);
        const service = yield* makeWithSampler({
          sample: Ref.updateAndGet(samples, (count) => count + 1).pipe(
            Effect.map((count) => sampleWithCpu(count * 100)),
          ),
          serverPid: 1,
        });
        yield* Effect.yieldNow;
        expect(yield* service.getSnapshot({})).toEqual({ kind: "warmingUp" });

        yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS} millis`);
        const result = yield* service.getSnapshot({});
        expect(result.kind).toBe("snapshot");
        const version = result.kind === "snapshot" ? result.snapshot.version : -1;
        expect(yield* service.getSnapshot({ sinceVersion: version })).toEqual({
          kind: "unchanged",
          version,
        });
        expect(yield* service.getSnapshot({ sinceVersion: version - 1 })).toMatchObject({
          kind: "snapshot",
        });
      }),
    ),
  );

  it.effect("keeps sampling after a failed sample", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const service = yield* makeWithSampler({
          sample: Ref.updateAndGet(attempts, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 2 ? Effect.die("boom") : Effect.succeed(sampleWithCpu(count * 100)),
            ),
          ),
          serverPid: 1,
        });
        yield* Effect.yieldNow;
        yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS} millis`);
        expect((yield* service.getSnapshot({})).kind).toBe("warmingUp");
        yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS} millis`);
        expect((yield* service.getSnapshot({})).kind).toBe("snapshot");
      }),
    ),
  );

  it.effect("samples without recording trace spans", () =>
    Effect.gen(function* () {
      const spanNames: Array<string> = [];
      const tracer = Tracer.make({
        span: (options) => {
          spanNames.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      const samples = yield* Ref.make(0);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* makeWithSampler({
            sample: Ref.updateAndGet(samples, (count) => count + 1).pipe(
              Effect.map((count) => sampleWithCpu(count * 100)),
              Effect.withSpan("HostMonitor.sample"),
            ),
            serverPid: 1,
          });
          yield* Effect.yieldNow;
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS * 3} millis`);
          expect((yield* service.getSnapshot({})).kind).toBe("snapshot");
        }),
      ).pipe(Effect.withTracer(tracer));
      expect(yield* Ref.get(samples)).toBeGreaterThan(1);
      // Only the one-time startup span; no span per sample.
      expect(spanNames).toEqual(["HostMonitorService.make"]);
    }),
  );

  it.effect("answers as an unavailable host off Linux", () =>
    Effect.gen(function* () {
      const service = yield* HostMonitorService;
      expect(yield* service.getSnapshot({})).toEqual({
        kind: "unavailable",
        reason: "System monitor is only supported on Linux hosts.",
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("answers as an unavailable host when the layer is absent", () =>
    Effect.gen(function* () {
      const service = yield* orUnavailable;
      expect((yield* service.getSnapshot({})).kind).toBe("unavailable");
    }),
  );

  it("requires environment maintain access", () => {
    expect(requiredScopeForRpcMethod(HOST_MONITOR_WS_METHODS.getSnapshot)).toBe(
      "environment:maintain",
    );
  });
});
