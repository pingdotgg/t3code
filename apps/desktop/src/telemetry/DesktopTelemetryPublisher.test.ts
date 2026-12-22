import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { HostPowerSnapshot } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";

import type * as Electron from "electron";
import * as NodeEvents from "node:events";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopTelemetryPublisher from "./DesktopTelemetryPublisher.ts";
import * as DesktopRendererHistory from "./DesktopRendererHistory.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";

const publisherLayer = (
  probe: Effect.Effect<HostPowerSnapshot["lowPowerMode"]> = Effect.succeed("unknown"),
) =>
  Layer.effect(
    DesktopTelemetryPublisher.DesktopTelemetryPublisher,
    DesktopTelemetryPublisher.make(probe),
  );

const layerHistory = Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
  register: () => Effect.void,
  recordMetrics: () => Effect.void,
  shutdown: Effect.void,
});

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

const makePublisher = Effect.fnUntraced(function* (
  probe: Effect.Effect<HostPowerSnapshot["lowPowerMode"]>,
) {
  const listeners = new Map<string, () => void>();
  const layer = publisherLayer(probe).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerElectronApp([]),
        layerHistory,
        Layer.mock(ElectronShell.ElectronShell, {}),
        Layer.mock(DesktopShellEnvironment.DesktopShellEnvironment, { updates: Stream.empty }),
        Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
          isOnBatteryPower: Effect.succeed(false),
          getSystemIdleTime: Effect.succeed(0),
          getSystemIdleState: () => Effect.succeed("active"),
          getCurrentThermalState: Effect.succeed("nominal" as const),
          onSimpleEvent: (name, listener) =>
            Effect.sync(() => {
              listeners.set(name, listener);
            }),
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
  return { publisher, latest, listeners };
});

describe("DesktopTelemetryPublisher", () => {
  it.effect("throttles OS probes during live diagnostics and slows samples in low power mode", () =>
    Effect.gen(function* () {
      let probes = 0;
      const { publisher, latest } = yield* makePublisher(
        Effect.sync(() => (++probes === 1 ? "unknown" : "true")),
      );
      yield* TestClock.adjust(0);
      yield* publisher.handleControlForSource("live", {
        version: 1,
        type: "setDiagnosticsDemand",
        enabled: true,
      });
      yield* TestClock.adjust(0);
      const initial = yield* latest;
      yield* TestClock.adjust("29 seconds");
      assert.equal((yield* latest).sequence, initial.sequence + 29);
      assert.equal(probes, 1);
      yield* TestClock.adjust("1 second");
      const constrained = yield* latest;
      assert.equal(constrained.power.lowPowerMode, "true");
      assert.equal(probes, 2);
      yield* TestClock.adjust("14 seconds");
      assert.equal((yield* latest).sequence, constrained.sequence);
      yield* TestClock.adjust("1 second");
      assert.equal((yield* latest).sequence, constrained.sequence + 1);
      assert.equal((yield* latest).power.lowPowerMode, "true");
      yield* publisher.handleControlForSource("live", {
        version: 1,
        type: "setHostPowerIntervals",
        activeIntervalMs: 60_000,
        idleIntervalMs: 120_000,
      });
      yield* TestClock.adjust("30 seconds");
      assert.equal(probes, 2);
      yield* TestClock.adjust("15 seconds");
      assert.equal(probes, 3);
    }),
  );

  it.effect("waits for an offered suspend before sampling a queued diagnostics request", () =>
    Effect.gen(function* () {
      let probes = 0;
      const { publisher, latest, listeners } = yield* makePublisher(
        Effect.sync(() => {
          probes++;
          return "false" as const;
        }),
      );
      yield* TestClock.adjust(0);
      const initial = yield* latest;
      yield* publisher.handleControlForSource("live", {
        version: 1,
        type: "setDiagnosticsDemand",
        enabled: true,
      });
      listeners.get("suspend")?.();
      yield* TestClock.adjust(0);
      const snapshot = yield* latest;
      assert.isTrue(snapshot.power.suspended);
      assert.equal(snapshot.sequence, initial.sequence + 1);
      assert.equal(probes, 1);
    }),
  );

  it.effect(
    "refreshes low power on missed resume even if a battery event interrupts recovery",
    () =>
      Effect.gen(function* () {
        let probes = 0;
        const release = yield* Deferred.make<void>();
        const { latest, listeners } = yield* makePublisher(
          Effect.gen(function* () {
            if (++probes === 2) yield* Deferred.await(release);
            return probes >= 3 ? ("true" as const) : ("false" as const);
          }),
        );
        yield* TestClock.adjust(0);
        listeners.get("suspend")?.();
        yield* TestClock.adjust(0);
        const suspended = yield* latest;
        assert.isTrue(suspended.power.suspended);
        assert.equal(probes, 1);
        yield* TestClock.adjust("2 minutes");
        assert.equal(probes, 2);
        listeners.get("on-battery")?.();
        yield* Deferred.succeed(release, undefined);
        yield* TestClock.adjust(0);
        const recovered = yield* latest;
        assert.equal(recovered.sequence, suspended.sequence + 1);
        assert.isFalse(recovered.power.suspended);
        assert.equal(recovered.power.onBattery, "true");
        assert.equal(recovered.power.lowPowerMode, "true");
      }),
  );

  it.effect("discards an in-flight probe when the power source changes", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const retry = yield* Deferred.make<void>();
      let probes = 0;
      const { publisher, latest, listeners } = yield* makePublisher(
        Effect.gen(function* () {
          if (++probes === 1) {
            yield* Deferred.await(release);
            return "true" as const;
          }
          yield* Deferred.await(retry);
          return "false" as const;
        }),
      );
      yield* TestClock.adjust(0);
      listeners.get("on-battery")?.();
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust(0);
      assert.equal(probes, 2);
      assert.isTrue(Option.isNone(yield* publisher.latest));
      yield* Deferred.succeed(retry, undefined);
      yield* TestClock.adjust(0);
      const snapshot = yield* latest;
      assert.equal(snapshot.sequence, 1);
      assert.equal(snapshot.power.onBattery, "true");
      assert.equal(snapshot.power.lowPowerMode, "false");
      assert.equal(probes, 2);
    }),
  );

  it.effect("refreshes after resume and AC changes and timestamps completed probes", () =>
    Effect.gen(function* () {
      let probes = 0;
      const { latest, listeners } = yield* makePublisher(
        Effect.gen(function* () {
          probes++;
          if (probes === 1) yield* Effect.sleep(500);
          return probes % 2 === 0 ? ("true" as const) : ("false" as const);
        }),
      );
      yield* TestClock.adjust(500);
      assert.equal((yield* latest).sampledAtUnixMs, 500);
      listeners.get("suspend")?.();
      yield* TestClock.adjust(0);
      assert.isTrue((yield* latest).power.suspended);
      assert.equal(probes, 1);
      listeners.get("resume")?.();
      yield* TestClock.adjust(0);
      assert.equal((yield* latest).power.lowPowerMode, "true");
      listeners.get("on-battery")?.();
      yield* TestClock.adjust(0);
      assert.equal((yield* latest).power.lowPowerMode, "false");
      listeners.get("on-ac")?.();
      yield* TestClock.adjust(0);
      assert.equal((yield* latest).power.lowPowerMode, "true");
      assert.equal(probes, 4);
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
        const layer = publisherLayer().pipe(
          Layer.provide(
            Layer.mergeAll(
              layerElectronApp([]),
              layerPower,
              layerHistory,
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
