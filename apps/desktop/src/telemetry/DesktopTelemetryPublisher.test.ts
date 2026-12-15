import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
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

const registerPreviewRenderer = (tabId: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-renderer-tabid-",
    });
    const filePath = `${directory}/renderer-history.ndjson`;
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
    return yield* Effect.gen(function* () {
      const history = yield* DesktopRendererHistory.DesktopRendererHistory;
      yield* history.register(renderer as unknown as Electron.WebContents, {
        surface: "preview",
        tabId,
      });
      yield* Deferred.await(written);
      const line = (yield* fileSystem.readFileString(filePath)).split("\n")[0] ?? "";
      return JSON.parse(line) as { readonly tabId?: string };
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer));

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
      assert.include(current, `"tabId":"${"h".repeat(255)}…${"t".repeat(256)}"`);
      assert.notInclude(current, "h".repeat(256));
      assert.notInclude(current, "t".repeat(257));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a long preview tabId tuple intact below the bound", () =>
    Effect.gen(function* () {
      const environmentId = "env-1";
      const threadId = `imported-${"x".repeat(180)}`;
      const innerTabId = "preview-tab-42";
      const tabId = JSON.stringify([environmentId, threadId, innerTabId]);
      assert.isAbove(tabId.length, 150);
      assert.isAtMost(tabId.length, 512);

      const record = yield* registerPreviewRenderer(tabId);

      assert.strictEqual(record.tabId, tabId);
    }),
  );

  it.effect("compresses only the middle thread id of an oversized preview tabId tuple", () =>
    Effect.gen(function* () {
      const environmentId = "env-abc";
      const threadId = `imported-${"x".repeat(600)}-tail`;
      const innerTabId = "preview-tab-42";
      const tabId = JSON.stringify([environmentId, threadId, innerTabId]);
      assert.isAbove(tabId.length, 512);

      const record = yield* registerPreviewRenderer(tabId);
      const bounded = record.tabId;
      assert.isDefined(bounded);
      if (bounded === undefined) return;

      assert.isAtMost(bounded.length, 512);
      assert.notEqual(bounded, tabId);
      const parsed: unknown = JSON.parse(bounded);
      assert.isTrue(Array.isArray(parsed));
      if (!Array.isArray(parsed)) return;
      assert.lengthOf(parsed, 3);
      assert.strictEqual(parsed[0], environmentId);
      assert.strictEqual(parsed[2], innerTabId);
      assert.isString(parsed[1]);
      if (typeof parsed[1] === "string") {
        assert.include(parsed[1], "…");
        assert.isTrue(parsed[1].startsWith("imported-"));
        assert.isTrue(parsed[1].endsWith("-tail"));
        assert.isBelow(parsed[1].length, threadId.length);
      }
    }),
  );
});
