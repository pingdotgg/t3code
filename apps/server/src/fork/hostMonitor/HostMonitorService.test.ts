import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { HOST_MONITOR_WS_METHODS } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";
import * as Tracer from "effect/Tracer";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import {
  ACTIVE_WINDOW_MS,
  HostMonitorService,
  IDLE_PROCESS_INTERVAL_MS,
  layer,
  makeWithSampler,
  orUnavailable,
  SAMPLE_INTERVAL_MS,
} from "./HostMonitorService.ts";
import type { HostSampleScope, RawHostSample } from "./hostMonitor.logic.ts";

const sampleForScope = (
  scope: HostSampleScope,
  monoMs: number,
  cpuTotal: number,
  procCpuSeconds = 0,
): RawHostSample => {
  const includeVitals = scope === "vitalsOnly" || scope === "fullIdle" || scope === "full";
  const includeProcesses = scope !== "vitalsOnly";
  const hasMetadata = scope === "full" || scope === "processesOnly" || scope === "metadataOnly";
  const metadataOnly = scope === "metadataOnly";
  return {
    vitalsMonoMs: includeVitals ? monoMs : null,
    processesMonoMs: includeProcesses && !metadataOnly ? monoMs : null,
    vitals: includeVitals
      ? {
          hostname: "host",
          platform: "linux",
          cpuCount: 2,
          cpu: { overall: { idle: cpuTotal / 2, total: cpuTotal }, cores: [] },
          memoryTotalBytes: 100,
          memoryAvailableBytes: 50,
          memoryActiveBytes: null,
          memoryCacheBytes: null,
          disk: null,
        }
      : null,
    mounts: hasMetadata
      ? [
          {
            mountPoint: "/",
            device: "/dev/sda1",
            totalBytes: 1_000,
            freeBytes: 500,
            usedBytes: 500,
          },
        ]
      : null,
    processes: includeProcesses
      ? [
          {
            pid: 42,
            ppid: 1,
            startTimeTicks: "100",
            uid: hasMetadata ? 1000 : null,
            user: hasMetadata ? "dev" : null,
            name: "worker",
            command: hasMetadata ? "worker --run" : "worker",
            uptimeSeconds: hasMetadata ? 10 : null,
            cpuSeconds: procCpuSeconds,
            rssBytes: 4_096,
          },
        ]
      : null,
    hasMetadata,
    ...(metadataOnly ? { metadataOnly: true } : {}),
  };
};

const monotonicMs = Clock.monotonicTimeNanos.pipe(
  Effect.map((nanos) => Number(nanos / 1_000_000n)),
);

describe("HostMonitorService", () => {
  it.effect("warms up, then serves cached snapshots and unchanged answers by version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const samples = yield* Ref.make(0);
        const service = yield* makeWithSampler({
          sample: (scope = "full") =>
            Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(samples, (n) => n + 1);
              return sampleForScope(scope, count * SAMPLE_INTERVAL_MS, count * 100, count * 1.5);
            }),
          serverPid: 1,
        });
        yield* Effect.yieldNow;
        expect(yield* service.getSnapshot({})).toEqual({ kind: "warmingUp" });

        yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS} millis`);
        const result = yield* service.getSnapshot({});
        expect(result.kind).toBe("snapshot");
        const firstSnapshot = result.kind === "snapshot" ? result.snapshot : null;
        expect(firstSnapshot).not.toBeNull();

        // Reading the same version again reuses the cached materialized snapshot instance.
        const repeated = yield* service.getSnapshot({});
        expect(repeated.kind === "snapshot" ? repeated.snapshot : null).toBe(firstSnapshot);

        const version = firstSnapshot!.version;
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

  it.effect(
    "uses tiered 3s vitals / 30s idle process cadence and switches to 3s while active",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scopes: Array<{ readonly monoMs: number; readonly scope: HostSampleScope }> = [];
          const service = yield* makeWithSampler({
            sample: (scope = "full") =>
              Effect.gen(function* () {
                const monoMs = yield* monotonicMs;
                scopes.push({ monoMs, scope });
                return sampleForScope(scope, monoMs, (monoMs / 1000 + 1) * 100, monoMs / 2000);
              }),
            serverPid: 1,
          });

          // Startup runs 2 fullIdle ticks (t=0, t=3s) while idle so initial counters are warm.
          yield* Effect.yieldNow;
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS} millis`);
          expect(scopes.map((entry) => entry.scope)).toEqual(["fullIdle", "fullIdle"]);

          // Remaining idle for 27s (t=6s..30s): all ticks are vitalsOnly.
          yield* TestClock.adjust(`${IDLE_PROCESS_INTERVAL_MS - SAMPLE_INTERVAL_MS} millis`);
          expect(scopes.slice(2).every((entry) => entry.scope === "vitalsOnly")).toBe(true);
          expect(scopes.slice(2)).toHaveLength(9);

          // At t=33s (30s since last process scan at t=3s): background tick runs fullIdle.
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS} millis`);
          expect(scopes.at(-1)).toEqual({ monoMs: 33_000, scope: "fullIdle" });

          // Next idle ticks drop back to vitalsOnly (t=36s, 39s, 42s, 45s).
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS * 4} millis`);
          expect(scopes.slice(-4).every((entry) => entry.scope === "vitalsOnly")).toBe(true);

          // Opening /system at t=45s (12s since last process scan) triggers immediate processesOnly wake.
          const countBeforeOpen = scopes.length;
          const opened = yield* service.getSnapshot({});
          expect(opened.kind).toBe("snapshot");
          expect(scopes.slice(countBeforeOpen)).toEqual([
            { monoMs: 45_000, scope: "processesOnly" },
          ]);
          if (opened.kind === "snapshot") {
            // Process ran steadily at 50% CPU (0.5 s/s) across 30s idle + 12s wake -> unbiased 50%.
            expect(opened.snapshot.processes[0]!.cpuPercent).toEqual({
              live: 50,
              ewma30s: 50,
              ewma5m: 50,
            });
            expect(opened.snapshot.processes[0]!.command).toBe("worker --run");
            expect(opened.snapshot.mounts).toHaveLength(1);
          }

          // While active (< ACTIVE_WINDOW_MS = 15s), background ticks run full every 3s (t=48s, 51s, 54s, 57s).
          const countAfterOpen = scopes.length;
          yield* TestClock.adjust(`${ACTIVE_WINDOW_MS - SAMPLE_INTERVAL_MS} millis`);
          expect(scopes.slice(countAfterOpen).map((entry) => entry.scope)).toEqual([
            "full",
            "full",
            "full",
            "full",
          ]);

          // Once ACTIVE_WINDOW_MS expires (t=60s), background ticks fall back to vitalsOnly.
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS} millis`);
          expect(scopes.at(-1)).toEqual({ monoMs: 60_000, scope: "vitalsOnly" });
        }),
      ),
  );

  it.effect("deduplicates concurrent wake scans on getSnapshot with single-flight locking", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wakeCalls = yield* Ref.make(0);
        const wakeGate = yield* Deferred.make<void>();
        const wakeStarted = yield* Deferred.make<void>();
        const service = yield* makeWithSampler({
          sample: (scope = "full") =>
            Effect.gen(function* () {
              const monoMs = yield* monotonicMs;
              if (scope === "processesOnly") {
                yield* Ref.update(wakeCalls, (n) => n + 1);
                yield* Deferred.succeed(wakeStarted, undefined);
                yield* Deferred.await(wakeGate);
              }
              return sampleForScope(scope, monoMs, (monoMs / 1000 + 1) * 100, monoMs / 2000);
            }),
          serverPid: 1,
        });

        // Warm up (t=0, t=3s), then stay idle until t=15s so processes are stale (> 3s).
        yield* Effect.yieldNow;
        yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS * 5} millis`);

        const firstFiber = yield* Effect.forkChild(service.getSnapshot({}));
        yield* Deferred.await(wakeStarted);
        const secondFiber = yield* Effect.forkChild(service.getSnapshot({}));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(wakeGate, undefined);

        const [first, second] = yield* Effect.all([
          Fiber.join(firstFiber),
          Fiber.join(secondFiber),
        ]);
        expect(yield* Ref.get(wakeCalls)).toBe(1);
        expect(first.kind).toBe("snapshot");
        expect(second.kind).toBe("snapshot");
        if (first.kind === "snapshot" && second.kind === "snapshot") {
          expect(second.snapshot).toBe(first.snapshot);
        }
      }),
    ),
  );

  it.effect(
    "deduplicates concurrent wake callers even when a slow wake scan takes longer than SAMPLE_INTERVAL_MS",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const wakeCalls = yield* Ref.make(0);
          const scopes: Array<{ readonly monoMs: number; readonly scope: HostSampleScope }> = [];
          const service = yield* makeWithSampler({
            sample: (scope = "full") =>
              Effect.gen(function* () {
                if (scope === "processesOnly") {
                  yield* Ref.update(wakeCalls, (n) => n + 1);
                  // Slow wake scan takes 4500ms (> 3000ms SAMPLE_INTERVAL_MS).
                  yield* Effect.sleep(Duration.millis(4_500));
                }
                const monoMs = yield* monotonicMs;
                scopes.push({ monoMs, scope });
                return sampleForScope(scope, monoMs, (monoMs / 1000 + 1) * 100, monoMs / 2000);
              }),
            serverPid: 1,
          });

          // Warm up (t=0, t=3s), then stay idle until t=15s so processes are stale.
          yield* Effect.yieldNow;
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS * 5} millis`);

          // Launch 3 concurrent callers during the 4500ms wake scan.
          const f1 = yield* Effect.forkChild(service.getSnapshot({}));
          yield* Effect.yieldNow;
          const f2 = yield* Effect.forkChild(service.getSnapshot({}));
          yield* TestClock.adjust("1000 millis");
          const f3 = yield* Effect.forkChild(service.getSnapshot({}));
          yield* TestClock.adjust("3500 millis");

          const results = yield* Effect.all([Fiber.join(f1), Fiber.join(f2), Fiber.join(f3)]);
          expect(yield* Ref.get(wakeCalls)).toBe(1);
          for (const res of results) {
            expect(res.kind).toBe("snapshot");
          }
          if (
            results[0].kind === "snapshot" &&
            results[1].kind === "snapshot" &&
            results[2].kind === "snapshot"
          ) {
            expect(results[1].snapshot).toBe(results[0].snapshot);
            expect(results[2].snapshot).toBe(results[0].snapshot);
          }
        }),
      ),
  );

  it.effect(
    "bounds getSnapshot wake waiting and serves the stored snapshot when a wake scan stalls",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const wakeStarted = yield* Deferred.make<void>();
          const wakeGate = yield* Deferred.make<void>();
          const service = yield* makeWithSampler({
            sample: (scope = "full") =>
              Effect.gen(function* () {
                if (scope === "processesOnly") {
                  yield* Deferred.succeed(wakeStarted, undefined);
                  yield* Deferred.await(wakeGate);
                }
                const monoMs = yield* monotonicMs;
                return sampleForScope(scope, monoMs, (monoMs / 1000 + 1) * 100, monoMs / 2000);
              }),
            serverPid: 1,
          });

          // Warm up while idle (t=0, t=3s), then stay idle until t=15s so wake is needed.
          yield* Effect.yieldNow;
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS * 5} millis`);

          // Opening /system triggers a stalled wake; caller must unblock after the wake wait bound.
          const firstFiber = yield* Effect.forkChild(service.getSnapshot({}));
          yield* Deferred.await(wakeStarted);
          yield* TestClock.adjust("5 seconds");
          const first = yield* Fiber.join(firstFiber);
          expect(first.kind).toBe("snapshot");
          if (first.kind === "snapshot") {
            expect(first.snapshot.processes).toHaveLength(1);
          }

          // Subsequent callers while the wake is still stalled return immediately without waiting.
          const second = yield* service.getSnapshot({});
          expect(second.kind).toBe("snapshot");

          // Once the stalled wake finally completes, the next call serves the hydrated snapshot.
          yield* Deferred.succeed(wakeGate, undefined);
          yield* Effect.yieldNow;
          const hydrated = yield* service.getSnapshot({});
          expect(hydrated.kind).toBe("snapshot");
          if (hydrated.kind === "snapshot") {
            expect(hydrated.snapshot.mounts).toHaveLength(1);
            expect(hydrated.snapshot.processes[0]!.command).toBe("worker --run");
          }
        }),
      ),
  );

  it.effect(
    "prevents back-to-back scan collisions under 5ms scan duration, 100Hz jiffies, and active 2s polling",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const SCAN_DURATION_MS = 5;
          const calls: Array<{
            readonly scope: HostSampleScope;
            readonly startMonoMs: number;
            readonly dtVitalsMs: number | null;
            readonly dtProcessesMs: number | null;
          }> = [];
          let lastVitalsMono: number | null = null;
          let lastProcessesMono: number | null = null;

          const service = yield* makeWithSampler({
            sample: (scope = "full") =>
              Effect.gen(function* () {
                const startMonoMs = yield* monotonicMs;
                // Simulate realistic 5ms scan time so completion > start.
                yield* Effect.sleep(Duration.millis(SCAN_DURATION_MS));
                const endMonoMs = yield* monotonicMs;
                // 100Hz jiffies quantization: steady 50% host CPU and 100% single-core process CPU.
                const cpuTotalJiffies = Math.floor(endMonoMs / 10) * 2;
                const procCpuSeconds = Math.floor(endMonoMs / 10) / 100;
                const raw = sampleForScope(scope, endMonoMs, cpuTotalJiffies, procCpuSeconds);
                const dtVitalsMs =
                  raw.vitalsMonoMs !== null && lastVitalsMono !== null
                    ? raw.vitalsMonoMs - lastVitalsMono
                    : null;
                const dtProcessesMs =
                  raw.processesMonoMs !== null && lastProcessesMono !== null
                    ? raw.processesMonoMs - lastProcessesMono
                    : null;
                if (raw.vitalsMonoMs !== null) lastVitalsMono = raw.vitalsMonoMs;
                if (raw.processesMonoMs !== null) lastProcessesMono = raw.processesMonoMs;
                calls.push({ scope, startMonoMs, dtVitalsMs, dtProcessesMs });
                return raw;
              }),
            serverPid: 1,
          });

          // Warm up (t=0..5, t=3005..3010) and sit idle until 100ms before the t=15025 tick.
          yield* Effect.yieldNow;
          yield* TestClock.adjust("14925 millis");

          // Open /system 100ms before the next periodic tick: triggers one processesOnly wake.
          const openFiber = yield* Effect.forkChild(service.getSnapshot({}));
          yield* TestClock.adjust(`${SCAN_DURATION_MS} millis`);
          const opened = yield* Fiber.join(openFiber);
          expect(opened.kind).toBe("snapshot");

          // Now simulate steady active polling every 2000ms for 24s (including polls landing
          // 1ms past periodic start while periodic completion is 5ms later).
          for (let step = 0; step < 12; step += 1) {
            yield* TestClock.adjust("2000 millis");
            const res = yield* service.getSnapshot({});
            expect(res.kind).toBe("snapshot");
            if (res.kind === "snapshot") {
              expect(res.snapshot.cpuTotal.ewma30s).not.toBeNull();
              expect(res.snapshot.processes[0]!.cpuPercent.ewma30s).not.toBeNull();
              expect(res.snapshot.processes[0]!.cpuPercent.live).toBeLessThanOrEqual(110);
            }
          }

          // Zero wake scans after the initial open, and zero short-interval (< 3000ms) collisions!
          const wakeScans = calls.filter((c) => c.scope === "processesOnly");
          expect(wakeScans).toHaveLength(1);
          const shortVitals = calls.filter(
            (c) => c.dtVitalsMs !== null && c.dtVitalsMs < SAMPLE_INTERVAL_MS,
          );
          const shortProcesses = calls.filter(
            (c) => c.dtProcessesMs !== null && c.dtProcessesMs < SAMPLE_INTERVAL_MS,
          );
          expect(shortVitals).toEqual([]);
          expect(shortProcesses).toEqual([]);
        }),
      ),
  );

  it.effect(
    "hydrates metadata without advancing CPU counters when opening within < 3s of an idle fullIdle scan",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const scopes: Array<{ readonly monoMs: number; readonly scope: HostSampleScope }> = [];
          const service = yield* makeWithSampler({
            sample: (scope = "full") =>
              Effect.gen(function* () {
                const monoMs = yield* monotonicMs;
                scopes.push({ monoMs, scope });
                // Return huge cpuSeconds on metadataOnly to prove reducer ignores it.
                const procCpu = scope === "metadataOnly" ? 9_999 : monoMs / 2_000;
                return sampleForScope(scope, monoMs, (monoMs / 1000 + 1) * 100, procCpu);
              }),
            serverPid: 1,
          });

          // Warm up while idle (t=0, t=3000 -> both fullIdle, processesHaveMetadata = false).
          yield* Effect.yieldNow;
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS} millis`);
          expect(scopes.map((s) => s.scope)).toEqual(["fullIdle", "fullIdle"]);

          // Open /system 500ms later (< SAMPLE_INTERVAL_MS): must run metadataOnly, not processesOnly!
          yield* TestClock.adjust("500 millis");
          const opened = yield* service.getSnapshot({});
          expect(scopes.at(-1)).toEqual({ monoMs: 3_500, scope: "metadataOnly" });
          expect(opened.kind).toBe("snapshot");
          if (opened.kind === "snapshot") {
            expect(opened.snapshot.mounts).toHaveLength(1);
            expect(opened.snapshot.processes[0]).toMatchObject({
              uid: 1000,
              user: "dev",
              command: "worker --run",
              uptimeSeconds: 10,
              cpuPercent: { live: 50, ewma30s: 50, ewma5m: 50 },
            });
          }

          // Next periodic tick at t=6000 runs full (3000ms after t=3000 fullIdle).
          yield* TestClock.adjust("2500 millis");
          expect(scopes.at(-1)).toEqual({ monoMs: 6_000, scope: "full" });
        }),
      ),
  );

  it.effect("keeps sampling after a failed sample", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const service = yield* makeWithSampler({
          sample: (scope = "full") =>
            Ref.updateAndGet(attempts, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 2
                  ? Effect.die("boom")
                  : Effect.succeed(sampleForScope(scope, count * SAMPLE_INTERVAL_MS, count * 100)),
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

  it.effect("samples and wakes without recording trace spans", () =>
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
            sample: (scope = "full") =>
              Ref.updateAndGet(samples, (count) => count + 1).pipe(
                Effect.map((count) =>
                  sampleForScope(scope, count * SAMPLE_INTERVAL_MS, count * 100),
                ),
                Effect.withSpan("HostMonitor.sample"),
              ),
            serverPid: 1,
          });
          yield* Effect.yieldNow;
          // Advance past idle gap so getSnapshot also triggers a wake scan.
          yield* TestClock.adjust(`${SAMPLE_INTERVAL_MS * 5} millis`);
          expect((yield* service.getSnapshot({})).kind).toBe("snapshot");
        }),
      ).pipe(Effect.withTracer(tracer));
      expect(yield* Ref.get(samples)).toBeGreaterThan(2);
      // Only the one-time startup span; no span per periodic tick or wake scan.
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
