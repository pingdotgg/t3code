import { DesktopHostTelemetryMessage } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { HostPowerSnapshot } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as Electron from "electron";
import * as NodeEvents from "node:events";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopLowPowerMode from "./DesktopLowPowerMode.ts";
import * as DesktopTelemetryPublisher from "./DesktopTelemetryPublisher.ts";
import * as DesktopRendererHistory from "./DesktopRendererHistory.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";

const layerHistory = Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
  register: () => Effect.void,
  recordMetrics: () => Effect.void,
  shutdown: Effect.void,
});

const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopHostTelemetryMessage),
);

function layerElectronApp(
  metrics: ReadonlyArray<Electron.ProcessMetric>,
  onMetricsRead: () => void = () => undefined,
) {
  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("T3 Code"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit: Effect.void,
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.sync(() => {
      onMetricsRead();
      return metrics;
    }),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: () => Effect.void,
    on: () => Effect.void,
  } satisfies ElectronApp.ElectronApp["Service"]);
}

describe("DesktopTelemetryPublisher", () => {
  it.effect("reports low power mode, slows live diagnostics, and samples while a probe hangs", () =>
    Effect.gen(function* () {
      const listeners = new Map<string, () => void>();
      let read: DesktopLowPowerMode.DesktopLowPowerMode["Service"]["read"] = Effect.succeed("true");
      const layer = DesktopTelemetryPublisher.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerElectronApp([]),
            layerHistory,
            Layer.succeed(DesktopLowPowerMode.DesktopLowPowerMode, {
              read: Effect.suspend(() => read),
            }),
            Layer.mock(ElectronShell.ElectronShell, {}),
            Layer.mock(DesktopShellEnvironment.DesktopShellEnvironment, { updates: Stream.empty }),
            Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
              isOnBatteryPower: Effect.succeed(false),
              getSystemIdleTime: Effect.succeed(0),
              getSystemIdleState: () => Effect.succeed("active"),
              getCurrentThermalState: Effect.succeed("nominal" as const),
              onSimpleEvent: (name, listener) => Effect.sync(() => listeners.set(name, listener)),
              onThermalStateChange: () => Effect.void,
              onSpeedLimitChange: () => Effect.void,
            }),
          ),
        ),
      );
      const publisher = Context.get(
        yield* Layer.build(layer),
        DesktopTelemetryPublisher.DesktopTelemetryPublisher,
      );
      const latest = publisher.latest.pipe(Effect.map(Option.getOrThrow));
      const snapshots = yield* Stream.toPull(publisher.changes);
      const awaitPower = Effect.fnUntraced(function* (
        matches: (power: HostPowerSnapshot) => boolean,
      ) {
        while (true) {
          const match = (yield* snapshots).findLast((snapshot) => matches(snapshot.power));
          if (match) return match;
        }
      });
      yield* publisher.handleControlForSource("live", {
        version: 1,
        type: "setDiagnosticsDemand",
        enabled: true,
      });
      const constrained = yield* awaitPower((power) => power.lowPowerMode === "true");
      yield* TestClock.adjust("14 seconds");
      assert.equal((yield* latest).sequence, constrained.sequence);

      read = Effect.succeed("false");
      listeners.get("on-ac")?.();
      const normal = yield* awaitPower((power) => power.lowPowerMode === "false");
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* latest).sequence, normal.sequence + 3);

      read = Effect.never;
      yield* TestClock.adjust("30 seconds");
      listeners.get("suspend")?.();
      yield* awaitPower((power) => power.suspended);
    }),
  );

  it.effect(
    "forwards shell discovery while a telemetry sample is pending and stops on scope close",
    () =>
      Effect.gen(function* () {
        const pollStarted = yield* Deferred.make<void>();
        const blockPoll = yield* Deferred.make<void>();
        const layerPower = Layer.succeed(
          ElectronPowerMonitor.ElectronPowerMonitor,
          ElectronPowerMonitor.ElectronPowerMonitor.of({
            isOnBatteryPower: Effect.succeed(false),
            getSystemIdleTime: Deferred.succeed(pollStarted, undefined).pipe(
              Effect.andThen(Deferred.await(blockPoll)),
              Effect.as(0),
            ),
            getSystemIdleState: () => Effect.succeed("active"),
            getCurrentThermalState: Effect.succeed("nominal"),
            onSimpleEvent: () => Effect.void,
            onThermalStateChange: () => Effect.void,
            onSpeedLimitChange: () => Effect.void,
          }),
        );
        const layer = DesktopTelemetryPublisher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerElectronApp([]),
              layerPower,
              layerHistory,
              Layer.mock(DesktopLowPowerMode.DesktopLowPowerMode, {
                read: Effect.succeed("unknown" as const),
              }),
              Layer.mock(ElectronShell.ElectronShell, {}),
              Layer.succeed(DesktopShellEnvironment.DesktopShellEnvironment, {
                installIntoProcess: Effect.succeed(true),
                awaitDiscovery: Effect.succeed(true),
                awaitUserShellDiscovery: Effect.succeed(true),
                discoveryFinished: Effect.succeed(true),
                updates: Stream.make({
                  version: 1,
                  type: "shellEnvironment",
                  discovered: true,
                  platform: "darwin",
                  environment: { PATH: "/discovered/bin" },
                }),
              }),
            ),
          ),
        );
        const scope = yield* Scope.make();

        const context = yield* Layer.buildWithScope(layer, scope);
        const publisher = Context.get(context, DesktopTelemetryPublisher.DesktopTelemetryPublisher);
        const update = yield* publisher.encoded.pipe(
          Stream.filter((bytes) => new TextDecoder().decode(bytes).includes("shellEnvironment")),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(update));
        if (Option.isSome(update))
          assert.include(new TextDecoder().decode(update.value), "/discovered/bin");
        yield* Deferred.await(pollStarted);

        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(Effect.forkDetach);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.isDefined(closeFiber.pollUnsafe());
      }),
  );

  it.effect("routes Cua Driver requests and reports through the primary backend", () =>
    Effect.gen(function* () {
      const layerPower = Layer.succeed(
        ElectronPowerMonitor.ElectronPowerMonitor,
        ElectronPowerMonitor.ElectronPowerMonitor.of({
          isOnBatteryPower: Effect.succeed(false),
          getSystemIdleTime: Effect.succeed(0),
          getSystemIdleState: () => Effect.succeed("active"),
          getCurrentThermalState: Effect.succeed("nominal"),
          onSimpleEvent: () => Effect.void,
          onThermalStateChange: () => Effect.void,
          onSpeedLimitChange: () => Effect.void,
        }),
      );
      const layer = DesktopTelemetryPublisher.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerElectronApp([]),
            layerPower,
            layerHistory,
            Layer.mock(DesktopLowPowerMode.DesktopLowPowerMode, {
              read: Effect.succeed("unknown" as const),
            }),
            Layer.mock(ElectronShell.ElectronShell, {}),
            Layer.mock(DesktopShellEnvironment.DesktopShellEnvironment, { updates: Stream.empty }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const publisher = yield* DesktopTelemetryPublisher.DesktopTelemetryPublisher;
        const decoder = new TextDecoder();

        yield* publisher.handleControlForSource("wsl:Ubuntu", {
          version: 1,
          type: "cuaDriverRequest",
          requestId: "remote",
          enabled: true,
        });
        yield* publisher.handleControlForSource("primary", {
          version: 1,
          type: "cuaDriverRequest",
          requestId: "local",
          enabled: true,
        });
        const cuaRequest = yield* Stream.runHead(publisher.cuaRequests);
        assert.equal(Option.getOrThrow(cuaRequest).requestId, "local");
        yield* publisher.removeControlSource("wsl:Ubuntu");
        yield* publisher.removeControlSource("primary");
        const detachRequest = Option.getOrThrow(yield* Stream.runHead(publisher.cuaRequests));
        assert.equal(detachRequest.requestId, "desktop-primary-detached");
        assert.equal(detachRequest.enabled, false);

        const primaryAttached = yield* Deferred.make<void>();
        const cuaReportFiber = yield* publisher.encodedForSource("primary").pipe(
          Stream.mapEffect((bytes) => decodeMessage(decoder.decode(bytes).trim())),
          Stream.tap((message) =>
            message.type === "desktopTelemetryHello"
              ? Deferred.succeed(primaryAttached, undefined)
              : Effect.void,
          ),
          Stream.filter((message) => message.type === "cuaDriverReport"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Deferred.await(primaryAttached);
        const cuaReport = {
          version: 1,
          type: "cuaDriverReport",
          requestId: "local",
          status: "ready",
          mcp: {
            command: "/driver",
            args: ["mcp"],
            environment: [{ name: "SESSION", value: "opaque" }],
          },
        } as const;
        yield* publisher.publishCuaReport(cuaReport);
        assert.deepEqual(Option.getOrThrow(yield* Fiber.join(cuaReportFiber)), cuaReport);
      }).pipe(Effect.provide(layer));
    }),
  );
});

describe("DesktopRendererHistory", () => {
  it.effect("rotates retained incident history within three 256 kib files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-renderer-rotation-",
      });
      const filePath = `${directory}/renderer-history.ndjson`;
      const maxBytes = 256 * 1_024;
      const encodeSeed = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Struct({ seed: Schema.String })),
      );
      for (const [suffix, seed] of [
        ["", "current"],
        [".1", "previous"],
        [".2", "expired"],
        [".3", "overflow"],
      ] as const) {
        const encodedSeed = yield* encodeSeed({ seed });
        yield* fileSystem.writeFileString(
          `${filePath}${suffix}`,
          `${encodedSeed.padEnd(maxBytes - 1, " ")}\n`,
        );
      }
      const written = yield* Deferred.make<void>();
      const layerFile = Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        writeFile: (target, bytes, options) =>
          fileSystem
            .writeFile(target, bytes, options)
            .pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
      });
      const layer = DesktopRendererHistory.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              DesktopEnvironment.DesktopEnvironment,
              DesktopEnvironment.DesktopEnvironment.of({
                logDir: directory,
              } as DesktopEnvironment.DesktopEnvironment["Service"]),
            ),
            layerFile,
          ),
        ),
      );
      const renderer = Object.assign(new NodeEvents.EventEmitter(), {
        id: 7,
        getOSProcessId: () => 9_001,
        isDestroyed: () => false,
      });
      yield* Effect.gen(function* () {
        const history = yield* DesktopRendererHistory.DesktopRendererHistory;
        yield* history.register(renderer as unknown as Electron.WebContents, {
          surface: "preview",
          tabId: `${"h".repeat(500)}${"t".repeat(500)}`,
        });
        yield* Deferred.await(written);
      }).pipe(Effect.provide(layer));
      assert.deepEqual((yield* fileSystem.readDirectory(directory)).sort(), [
        "renderer-history.ndjson",
        "renderer-history.ndjson.1",
        "renderer-history.ndjson.2",
      ]);
      let totalBytes = 0;
      for (const suffix of ["", ".1", ".2"]) {
        const size = Number((yield* fileSystem.stat(`${filePath}${suffix}`)).size);
        assert.isAtMost(size, maxBytes);
        totalBytes += size;
      }
      assert.isAtMost(totalBytes, 3 * maxBytes);
      assert.include(yield* fileSystem.readFileString(`${filePath}.1`), '"seed":"current"');
      assert.include(yield* fileSystem.readFileString(`${filePath}.2`), '"seed":"previous"');
      const current = yield* fileSystem.readFileString(filePath);
      assert.include(current, `"tabId":"${"h".repeat(127)}…${"t".repeat(128)}"`);
      assert.notInclude(current, "h".repeat(128));
      assert.notInclude(current, "t".repeat(129));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
