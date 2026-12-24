import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopCuaDriverReport, DesktopCuaDriverRequest } from "@t3tools/contracts/cua";
import type { DesktopMacPermissionStates } from "@t3tools/contracts/ipc";
import { DesktopHostTelemetryMessage } from "@t3tools/contracts/resourceTelemetry";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { DesktopTelemetryPublisher } from "../telemetry/DesktopTelemetryPublisher.ts";
import { make, type DesktopCuaDriverDependencies } from "./DesktopCuaDriver.ts";

const encodeMessage = Schema.encodeEffect(Schema.fromJsonString(DesktopHostTelemetryMessage));
const decodeMessage = Schema.decodeEffect(Schema.fromJsonString(DesktopHostTelemetryMessage));

const descriptor = {
  command: "/native/driver",
  args: ["mcp", "--session", "opaque"],
  environment: [{ name: "CUA_SESSION", value: "test-value" }],
};
const environmentLayer = (platform: NodeJS.Platform = "linux") =>
  DesktopEnvironment.layer({
    dirname: "/app",
    homeDirectory: "/home/test",
    platform,
    processArch: "x64",
    appVersion: "1.0.0",
    appPath: "/app",
    isPackaged: true,
    resourcesPath: "/resources",
    runningUnderArm64Translation: false,
  }).pipe(Layer.provide(Layer.mergeAll(NodePath.layerPosix, DesktopConfig.layerTest({}))));

const fixture = Effect.fn(function* (
  failStart = false,
  macPermissions?: DesktopMacPermissionStates,
  control: { holdStart?: boolean; holdStop?: boolean } = {},
) {
  const requests = yield* Queue.unbounded<DesktopCuaDriverRequest>();
  const reports = yield* Queue.unbounded<DesktopCuaDriverReport>();
  const exits: Array<() => void> = [];
  const starting = yield* Queue.unbounded<void>();
  const stopping = yield* Queue.unbounded<void>();
  const destroyed = yield* Queue.unbounded<void>();
  const startGate = Promise.withResolvers<void>();
  const stopGate = Promise.withResolvers<void>();
  let starts = 0;
  let stops = 0;
  let destroys = 0;
  const requestedPermissions: string[] = [];
  const dependencies: DesktopCuaDriverDependencies = {
    readMacPermissions: async () =>
      macPermissions ?? { accessibility: "granted", screenRecording: "granted" },
    requestMacPermission: async (permission) => {
      requestedPermissions.push(permission);
    },
    loadEmbedded: async () => ({
      EmbeddedCuaDriverHost: class {
        static withOptions() {
          return new this();
        }
        async start() {
          starts++;
          Queue.offerUnsafe(starting, undefined);
          if (control.holdStart) await startGate.promise;
          if (failStart) throw new Error("private host details");
          return {
            socketPath: "/socket",
            pid: 100,
            generation: String(starts),
            driverVersion: "0.24",
            contractVersion: "1",
            mcpProtocolVersion: "1",
            mcp: descriptor,
          };
        }
        async stop() {
          stops++;
          Queue.offerUnsafe(stopping, undefined);
          if (control.holdStop) await stopGate.promise;
        }
        uniffiDestroy() {
          destroys++;
          Queue.offerUnsafe(destroyed, undefined);
        }
        waitForExit(generation: string, options?: { signal: AbortSignal }) {
          return new Promise<{ generation: string; success: boolean }>((resolve) => {
            exits.push(() => resolve({ generation, success: false }));
            options?.signal.addEventListener(
              "abort",
              () => resolve({ generation, success: false }),
              { once: true },
            );
          });
        }
      },
    }),
  };
  const publisher = DesktopTelemetryPublisher.of({
    latest: Effect.succeedNone,
    changes: Stream.empty,
    encoded: Stream.empty,
    encodedForSource: () => Stream.empty,
    handleControlForSource: () => Effect.void,
    removeControlSource: () => Effect.void,
    updateRequests: Stream.empty,
    updateCommits: Stream.empty,
    updateCancellations: Stream.empty,
    publishUpdateReport: () => Effect.void,
    cuaRequests: Stream.fromQueue(requests),
    publishCuaReport: (report) => Queue.offer(reports, report).pipe(Effect.asVoid),
  });
  const driver = yield* make(dependencies).pipe(
    Effect.provideService(DesktopTelemetryPublisher, publisher),
    Effect.provide(environmentLayer(macPermissions ? "darwin" : "linux")),
  );
  yield* driver.listen;
  return {
    restart: driver.restart,
    request: (requestId: string, enabled: boolean) =>
      Queue.offer(requests, { version: 1, type: "cuaDriverRequest", requestId, enabled }),
    next: Queue.take(reports),
    starting: Queue.take(starting),
    stopping: Queue.take(stopping),
    destroyed: Queue.take(destroyed),
    releaseStart: Effect.sync(() => startGate.resolve()),
    releaseStop: Effect.sync(() => stopGate.resolve()),
    exits,
    requestedPermissions,
    counts: () => ({ starts, stops, destroys }),
  };
});

describe("DesktopCuaDriver", () => {
  it.effect("returns the exact descriptor, reuses the host, and stops it once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const test = yield* fixture();
        yield* test.request("start", true);
        const ready = yield* test.next;
        const json = yield* encodeMessage(ready);
        assert.deepEqual(yield* decodeMessage(json), {
          version: 1,
          type: "cuaDriverReport",
          requestId: "start",
          status: "ready",
          mcp: { ...descriptor, socketPath: "/socket" },
        });
        yield* test.request("same", true);
        assert.equal((yield* test.next).requestId, "same");
        yield* test.request("stop", false);
        assert.equal((yield* test.next).status, "stopped");
        yield* test.request("stop-again", false);
        yield* test.next;
        assert.deepEqual(test.counts(), { starts: 1, stops: 1, destroys: 1 });
      }),
    ),
  );

  it.effect("restart stops the active host, reports it, and lets a new session start one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const test = yield* fixture();
        yield* test.request("start", true);
        assert.equal((yield* test.next).status, "ready");
        yield* test.restart;
        const report = yield* test.next;
        assert.deepEqual(report, {
          version: 1,
          type: "cuaDriverReport",
          requestId: "start",
          status: "stopped",
        });
        yield* test.restart;
        yield* test.request("again", true);
        assert.equal((yield* test.next).status, "ready");
        assert.deepEqual(test.counts(), { starts: 2, stops: 1, destroys: 1 });
      }),
    ),
  );

  it.effect("reports a crash against the active request and allows a new host", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const test = yield* fixture();
        yield* test.request("first", true);
        yield* test.next;
        yield* test.request("current", true);
        yield* test.next;
        yield* Effect.sync(() => test.exits[0]!());
        const report = yield* test.next;
        assert.equal(report.status, "unavailable");
        assert.equal(report.requestId, "current");
        yield* test.request("restart", true);
        assert.equal((yield* test.next).status, "ready");
        assert.deepEqual(test.counts(), { starts: 2, stops: 1, destroys: 1 });
      }),
    ),
  );

  it.effect("cleans up failed starts without exposing native error details", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const test = yield* fixture(true);
        yield* test.request("failed", true);
        const report = yield* test.next;
        assert.equal(report.status, "unavailable");
        if (report.status !== "ready")
          assert.equal(report.message?.includes("private host details"), false);
        assert.deepEqual(test.counts(), { starts: 1, stops: 1, destroys: 1 });
      }),
    ),
  );

  it.effect("names the missing or restart-pending permission without constructing a host", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const missing = yield* fixture(false, {
          accessibility: "granted",
          screenRecording: "denied",
        });
        yield* missing.request("missing", true);
        const missingReport = yield* missing.next;
        assert.equal(missingReport.status, "unavailable");
        if (missingReport.status !== "ready") {
          assert.include(missingReport.message ?? "", "needs Screen Recording");
          assert.notInclude(missingReport.message ?? "", "Accessibility");
        }
        assert.deepEqual(missing.requestedPermissions, ["screen-recording"]);

        const pending = yield* fixture(false, {
          accessibility: "granted",
          screenRecording: "restart-required",
        });
        yield* pending.request("pending", true);
        const pendingReport = yield* pending.next;
        assert.equal(pendingReport.status, "unavailable");
        if (pendingReport.status !== "ready") {
          assert.include(pendingReport.message ?? "", "Screen Recording is granted");
          assert.include(pendingReport.message ?? "", "Restart T3 Code");
        }
        assert.deepEqual(pending.requestedPermissions, []);
        assert.deepEqual(pending.counts(), { starts: 0, stops: 0, destroys: 0 });
      }),
    ),
  );

  it.effect(
    "times out a hanging start and cleans up its late result without publishing ready",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const test = yield* fixture(false, undefined, { holdStart: true });
          yield* test.request("hanging", true);
          yield* test.starting;
          yield* TestClock.adjust("33 seconds");
          assert.equal((yield* test.next).status, "unavailable");
          yield* test.request("disable", false);
          yield* TestClock.adjust("3 seconds");
          assert.equal((yield* test.next).status, "unavailable");
          assert.deepEqual(test.counts(), { starts: 1, stops: 0, destroys: 0 });
          yield* test.releaseStart;
          yield* test.destroyed;
          yield* test.request("disabled", false);
          const report = yield* test.next;
          assert.equal(report.requestId, "disabled");
          assert.equal(report.status, "stopped");
          assert.deepEqual(test.counts(), { starts: 1, stops: 1, destroys: 1 });
        }),
      ),
  );

  it.effect("bounds a hanging stop and prevents another native host until cleanup settles", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const test = yield* fixture(false, undefined, { holdStop: true });
        yield* test.request("start", true);
        yield* test.next;
        yield* test.request("stop", false);
        yield* test.stopping;
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* test.next).status, "unavailable");
        yield* test.request("too-soon", true);
        assert.equal((yield* test.next).status, "unavailable");
        assert.deepEqual(test.counts(), { starts: 1, stops: 1, destroys: 0 });
        yield* test.releaseStop;
        yield* test.destroyed;
        yield* test.request("restart", true);
        assert.equal((yield* test.next).status, "ready");
        assert.deepEqual(test.counts(), { starts: 2, stops: 1, destroys: 1 });
      }),
    ),
  );

  it.effect("closes its scope while start hangs and cleans up after late completion", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const test = yield* fixture(false, undefined, { holdStart: true }).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      yield* test.request("start", true);
      yield* test.starting;
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(closing);
      assert.deepEqual(test.counts(), { starts: 1, stops: 0, destroys: 0 });
      yield* test.releaseStart;
      yield* test.destroyed;
      assert.deepEqual(test.counts(), { starts: 1, stops: 1, destroys: 1 });
    }),
  );

  it.effect("cleans up the active host when its scope closes", () =>
    Effect.gen(function* () {
      const test = yield* Effect.scoped(
        Effect.gen(function* () {
          const test = yield* fixture();
          yield* test.request("start", true);
          yield* test.next;
          return test;
        }),
      );
      assert.deepEqual(test.counts(), { starts: 1, stops: 1, destroys: 1 });
    }),
  );
});
