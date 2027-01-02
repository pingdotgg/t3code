import * as NodeServices from "@effect/platform-node/NodeServices";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as ServerConfig from "../config.ts";
import { rpcRequestDuration, withMetrics } from "../observability/Metrics.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as HealthTelemetry from "./HealthTelemetry.ts";
import { countToolNames, toolNameKey } from "./toolNames.ts";

type Recorded = readonly [event: string, properties: Readonly<Record<string, unknown>> | undefined];

/**
 * Starts the service over a saved state, then stops it cleanly. `work` runs in the first summary
 * window, and the run then waits for that summary.
 */
const runServer = (
  tier: "minimal" | "full",
  saved: object,
  windowCrashes: ReadonlyArray<"oom" | "killed"> = [],
  host: { readonly mode: "web" | "desktop"; readonly platform: NodeJS.Platform } = {
    mode: "web",
    platform: "linux",
  },
  work?: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const events: Array<Recorded> = [];
    const summarized = yield* Deferred.make<void>();
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const { stateDir } = config;
    const statePath = path.join(stateDir, "telemetry-health.json");
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    yield* fileSystem.writeFileString(statePath, JSON.stringify(saved));
    const analytics = Layer.succeed(AnalyticsService.AnalyticsService, {
      ...makeTestAnalytics((event, properties) =>
        Effect.gen(function* () {
          events.push([event, properties]);
          if (event === "server.perf.summary") yield* Deferred.succeed(summarized, undefined);
          return true;
        }),
      ),
      status: Effect.succeed({ effectiveTier: tier, configuredTier: tier }),
    });
    const crashesHandled = yield* Deferred.make<void>();
    const running = yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          HealthTelemetry.layer.pipe(
            Layer.provide(analytics),
            Layer.provide(Layer.succeed(ServerConfig.ServerConfig, { ...config, mode: host.mode })),
            Layer.provide(Layer.succeed(HostProcess.Platform, host.platform)),
            Layer.provide(
              DesktopTelemetryReceiver.layerTest({
                rendererGone: Stream.concat(
                  Stream.fromIterable(windowCrashes),
                  Stream.drain(Stream.fromEffect(Deferred.succeed(crashesHandled, undefined))),
                ),
              }),
            ),
          ),
        );
        // The listener has handled every crash when it pulls past the last one.
        yield* Deferred.await(crashesHandled);
        const health = yield* Effect.provide(HealthTelemetry.HealthTelemetry, context);
        const update = { id: "update-1", fromVersion: "1.0.0", targetVersion: "1.1.0" } as const;
        yield* health.updateSettled({ ...update, status: "committed" });
        yield* health.updateSettled({ ...update, status: "committed" });
        if (work !== undefined) {
          yield* Effect.forkScoped(work);
          yield* TestClock.adjust("6 hours");
          yield* Deferred.await(summarized);
        }
        return JSON.parse(yield* fileSystem.readFileString(statePath));
      }),
    );
    const stopped = JSON.parse(yield* fileSystem.readFileString(statePath));
    return { events, running, stopped };
  }).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-health-" })));

it.layer(NodeServices.layer)("HealthTelemetry", (it) => {
  it.effect("reports an unclean exit only when the level was Full then and is Full now", () =>
    Effect.gen(function* () {
      const crashed = yield* runServer("full", { running: { full: true }, uncleanExits: 2 });
      assert.deepEqual(crashed.events[0], [
        "app.crashed",
        { surface: "server", reason: "unclean_exit", count: 3 },
      ]);
      assert.deepEqual(crashed.running.running, { full: true });
      // A clean stop removes the mark, and the same update result is reported once.
      assert.isUndefined(crashed.stopped.running);
      assert.equal(crashed.events.filter(([event]) => event === "server.update.settled").length, 1);

      const belowFullThen = yield* runServer("full", { running: { full: false } });
      const belowFullNow = yield* runServer("minimal", { running: { full: true } });
      const cleanStop = yield* runServer("full", {});
      for (const run of [belowFullThen, belowFullNow, cleanStop]) {
        assert.isFalse(run.events.some(([event]) => event === "app.crashed"));
      }
      // What is not sent below Full is dropped, so a later Full does not send it.
      assert.equal(belowFullNow.stopped.uncleanExits, 0);

      // One event an hour: a crash loop adds to the count of the next event.
      const loop = yield* runServer("full", {
        running: { full: true },
        crashReportedAtMs: Number.MAX_SAFE_INTEGER,
      });
      assert.isFalse(loop.events.some(([event]) => event === "app.crashed"));
      assert.equal(loop.stopped.uncleanExits, 1);

      // The Windows desktop app force-kills its server, so that server leaves no mark.
      const windows = { mode: "desktop", platform: "win32" } as const;
      const forced = yield* runServer("full", { running: { full: true } }, [], windows);
      assert.isFalse(forced.events.some(([event]) => event === "app.crashed"));
      assert.isUndefined(forced.running.running);

      // Two window crashes in one hour are one event. Below Full there is none.
      const crashedWindows = yield* runServer("full", {}, ["oom", "killed"]);
      assert.deepEqual(
        crashedWindows.events.filter(([event]) => event === "app.crashed"),
        [["app.crashed", { surface: "desktop_window", reason: "oom", count: 1 }]],
      );
      const quiet = yield* runServer("minimal", {}, ["oom"]);
      assert.isFalse(quiet.events.some(([event]) => event === "app.crashed"));
    }),
  );

  it.effect("leaves open streams out of the RPC summary", () =>
    Effect.gen(function* () {
      const rpc = (method: string, duration: Duration.Input) =>
        Effect.sleep(duration).pipe(
          withMetrics({ timer: rpcRequestDuration, attributes: { method } }),
        );
      const { events } = yield* runServer(
        "full",
        {},
        [],
        undefined,
        Effect.all(
          [
            rpc(ORCHESTRATION_V2_WS_METHODS.subscribeShell, "20 minutes"),
            rpc(WS_METHODS.providerInstallSubscribe, "20 minutes"),
            rpc(WS_METHODS.serverGetConfig, "5 millis"),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      );
      const summary = events.find(([event]) => event === "server.perf.summary")?.[1];
      const timing = {
        p50Ms: summary?.rpcP50Ms,
        p95Ms: summary?.rpcP95Ms,
        maxMs: summary?.rpcMaxMs,
      };
      assert.equal(summary?.rpcCount, 1);
      assert.isBelow(Number(timing.maxMs), 100);
      assert.deepEqual(summary?.rpcSlowest, [
        { name: WS_METHODS.serverGetConfig, count: 1, ...timing },
      ]);
    }),
  );

  it.effect("keeps saved crash counts and update id when a state write fails mid-write", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const statePath = path.join(stateDir, "telemetry-health.json");
      const initial = {
        running: { full: true },
        uncleanExits: 2,
        crashReportedAtMs: Number.MAX_SAFE_INTEGER,
        reportedUpdateId: "update-1",
      };
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(statePath, JSON.stringify(initial));

      let toreWrite = false;
      const diskFull = (method: string, target: string) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method,
          pathOrDescriptor: target,
          cause: Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }),
        });
      const tornFirstWrite = FileSystem.make({
        ...fs,
        writeFile: (target, data, options) => {
          if (target === statePath && !toreWrite) {
            toreWrite = true;
            return fs
              .writeFile(target, data.slice(0, 12), options)
              .pipe(Effect.andThen(Effect.fail(diskFull("writeFile", target))));
          }
          return fs.writeFile(target, data, options);
        },
        open: (openedPath, options) =>
          fs.open(openedPath, options).pipe(
            Effect.map((file): FileSystem.File => {
              if (options?.flag !== "w" || toreWrite) return file;
              toreWrite = true;
              return Object.create(file, {
                writeAll: {
                  value: (chunk: Uint8Array) =>
                    file
                      .writeAll(chunk.slice(0, 12))
                      .pipe(Effect.andThen(Effect.fail(diskFull("writeAll", openedPath)))),
                },
              });
            }),
          ),
      });

      const events: Array<Recorded> = [];
      const duringRun = yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            HealthTelemetry.layer.pipe(
              Layer.provide(
                Layer.succeed(AnalyticsService.AnalyticsService, {
                  ...makeTestAnalytics((event, properties) =>
                    Effect.sync(() => {
                      events.push([event, properties]);
                      return true;
                    }),
                  ),
                  status: Effect.succeed({
                    effectiveTier: "full" as const,
                    configuredTier: "full" as const,
                  }),
                }),
              ),
              Layer.provide(Layer.succeed(FileSystem.FileSystem, tornFirstWrite)),
            ),
          );
          const health = yield* Effect.provide(HealthTelemetry.HealthTelemetry, context);
          yield* health.updateSettled({
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            status: "committed",
          });
          return yield* fs.readFileString(statePath);
        }),
      );

      assert.isTrue(toreWrite);
      assert.deepEqual(JSON.parse(duringRun), initial);
      assert.deepEqual(
        events.filter(([event]) => event === "server.update.settled"),
        [],
      );
      assert.deepEqual(
        (yield* fs.readDirectory(stateDir)).filter((entry) => entry.startsWith("t3-write-")),
        [],
      );
      assert.deepEqual(JSON.parse(yield* fs.readFileString(statePath)), {
        uncleanExits: 2,
        crashReportedAtMs: Number.MAX_SAFE_INTEGER,
        reportedUpdateId: "update-1",
      });
    }).pipe(Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-health-torn-" }))),
  );
});

describe("tool names", () => {
  it("counts a name from the closed list, and any other name as other", () => {
    assert.equal(toolNameKey("Read"), "Read");
    assert.equal(toolNameKey("mcp__t3-code__delegate_task"), "t3.delegate_task");
    assert.equal(toolNameKey("t3-code.delegate_task"), "t3.delegate_task");
    for (const custom of ["mcp__acme-internal__deploy", "acme.deploy", "Run manage_task", null]) {
      assert.equal(toolNameKey(custom), "other");
    }
    const many = Array.from({ length: 40 }, (_, index) => `tool-${index}`);
    const counts = countToolNames(["Read", "Read", ...many]);
    assert.equal(Object.keys(counts).length, 24);
    assert.deepInclude(counts, { Read: 2, other: 18 });
  });
});

describe("summarizeTimer", () => {
  it("summarizes what ran between two readings in bucket bounds", () => {
    const bounds = [1, 10, 100, Infinity];
    const before = { bounds, series: new Map([["server.getConfig", [1, 1, 1, 1]]]) };
    const after = {
      bounds,
      series: new Map([
        ["server.getConfig", [1, 5, 5, 5]],
        ["git.status", [0, 0, 9, 10]],
        ["idle.method", [0, 0, 0, 0]],
      ]),
    };
    assert.deepEqual(HealthTelemetry.summarizeTimer(before, after), {
      count: 14,
      p50Ms: 100,
      p95Ms: 200,
      maxMs: 200,
      slowest: [
        { name: "git.status", count: 10, p50Ms: 100, p95Ms: 200, maxMs: 200 },
        { name: "server.getConfig", count: 4, p50Ms: 10, p95Ms: 10, maxMs: 10 },
      ],
    });
    assert.isUndefined(HealthTelemetry.summarizeTimer(after, after));
  });
});
