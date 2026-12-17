import { DesktopWslStateSchema } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopShutdown from "../../app/DesktopShutdown.ts";
import * as DesktopState from "../../app/DesktopState.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopWslBackend from "../../wsl/DesktopWslBackend.ts";
import * as DesktopWslEnvironment from "../../wsl/DesktopWslEnvironment.ts";
import {
  getWslState,
  listWslDistros,
  setWslBackendEnabled,
  setWslDistro,
  setWslOnly,
} from "./wsl.ts";

const decodeWslState = Schema.decodeUnknownEffect(DesktopWslStateSchema);

const invokeGetWslState = getWslState.handler(undefined).pipe(Effect.flatMap(decodeWslState));
const invokeSetWslBackendEnabled = (enabled: boolean) =>
  setWslBackendEnabled.handler(enabled).pipe(Effect.flatMap(decodeWslState));
const invokeSetWslDistro = (distro: string | null) =>
  setWslDistro.handler(distro).pipe(Effect.flatMap(decodeWslState));
const invokeSetWslOnly = (enabled: boolean) =>
  setWslOnly.handler(enabled).pipe(Effect.flatMap(decodeWslState));

function layerWslBackend(input: { readonly onReconcile?: Effect.Effect<void> } = {}) {
  return Layer.succeed(
    DesktopWslBackend.DesktopWslBackend,
    DesktopWslBackend.DesktopWslBackend.of({
      reconcile: input.onReconcile ?? Effect.void,
      lastPreflightError: Effect.succeedNone,
    }),
  );
}

function layerLifecycle(relaunchReasons: Array<string>) {
  return Layer.succeed(
    DesktopLifecycle.DesktopLifecycle,
    DesktopLifecycle.DesktopLifecycle.of({
      relaunch: (reason) =>
        Effect.sync(() => {
          relaunchReasons.push(reason);
        }),
      register: Effect.void,
    }),
  );
}

const layerUnusedLifecycleRuntime = Layer.mergeAll(
  DesktopShutdown.layer,
  DesktopState.layer,
  Layer.succeed(
    DesktopEnvironment.DesktopEnvironment,
    DesktopEnvironment.DesktopEnvironment.of(
      {} as DesktopEnvironment.DesktopEnvironment["Service"],
    ),
  ),
  Layer.succeed(
    DesktopWindow.DesktopWindow,
    DesktopWindow.DesktopWindow.of({} as DesktopWindow.DesktopWindow["Service"]),
  ),
  Layer.succeed(
    ElectronApp.ElectronApp,
    ElectronApp.ElectronApp.of({} as ElectronApp.ElectronApp["Service"]),
  ),
  Layer.succeed(
    ElectronTheme.ElectronTheme,
    ElectronTheme.ElectronTheme.of({} as ElectronTheme.ElectronTheme["Service"]),
  ),
  Layer.succeed(
    ElectronDialog.ElectronDialog,
    ElectronDialog.ElectronDialog.of({} as ElectronDialog.ElectronDialog["Service"]),
  ),
  Layer.succeed(
    ElectronWindow.ElectronWindow,
    ElectronWindow.ElectronWindow.of({} as ElectronWindow.ElectronWindow["Service"]),
  ),
  DesktopClientSettings.layerTest(),
);

describe("WSL IPC", () => {
  it.effect("stages WSL-only preferences and relaunches only after enabling", () => {
    const relaunchReasons: Array<string> = [];
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        wslBackendEnabled: false,
        wslOnly: false,
      }),
      DesktopWslEnvironment.layerTest({ isAvailable: true }),
      layerWslBackend(),
      layerLifecycle(relaunchReasons),
      layerUnusedLifecycleRuntime,
    );

    return Effect.gen(function* () {
      const stagedMode = yield* invokeSetWslOnly(true);
      assert.equal(stagedMode.enabled, false);
      assert.equal(stagedMode.wslOnly, true);
      assert.deepEqual(relaunchReasons, []);

      yield* invokeSetWslDistro("Debian");
      assert.deepEqual(relaunchReasons, []);

      const state = yield* invokeSetWslBackendEnabled(true);
      assert.deepEqual(state, {
        enabled: true,
        distro: "Debian",
        available: true,
        wslOnly: true,
        distros: [],
        preflightError: null,
      });
      assert.deepEqual(relaunchReasons, ["wslBackendEnabled=true"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("clears wsl-only before relaunching when disabling a WSL-only backend", () => {
    const relaunchReasons: Array<string> = [];
    let reconcileCount = 0;
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        wslBackendEnabled: true,
        wslOnly: true,
      }),
      DesktopWslEnvironment.layerTest({ isAvailable: true }),
      layerWslBackend({
        onReconcile: Effect.sync(() => {
          reconcileCount += 1;
        }),
      }),
      layerLifecycle(relaunchReasons),
      layerUnusedLifecycleRuntime,
    );

    return Effect.gen(function* () {
      const state = yield* invokeSetWslBackendEnabled(false);
      const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
      const settings = yield* appSettings.get;

      assert.deepEqual(state, {
        enabled: false,
        distro: null,
        available: true,
        wslOnly: false,
        distros: [],
        preflightError: null,
      });
      assert.equal(settings.wslBackendEnabled, false);
      assert.equal(settings.wslOnly, false);
      assert.equal(reconcileCount, 0);
      assert.deepEqual(relaunchReasons, ["wslBackendEnabled=false"]);
    }).pipe(Effect.provide(layer));
  });
  it.effect("does not run wsl.exe to list distros while the WSL backend is off", () => {
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        wslBackendEnabled: false,
      }),
      // WSL was available at startup and was uninstalled since, so listing fails like wsl.exe does.
      DesktopWslEnvironment.layerTest({
        isAvailable: true,
        distroListError: new DesktopWslEnvironment.DesktopWslDistroListError({
          reason: "wsl.exe --list --verbose exited with code 1",
        }),
      }),
      layerWslBackend(),
      layerLifecycle([]),
      layerUnusedLifecycleRuntime,
    );
    let listings = 0;
    const countingLayer = Layer.effect(
      DesktopWslEnvironment.DesktopWslEnvironment,
      Effect.gen(function* () {
        const env = yield* DesktopWslEnvironment.DesktopWslEnvironment;
        const count = Effect.sync(() => {
          listings += 1;
        });
        return DesktopWslEnvironment.DesktopWslEnvironment.of({
          ...env,
          listDistros: Effect.andThen(count, env.listDistros),
          probeDistros: Effect.andThen(count, env.probeDistros),
        });
      }),
    ).pipe(Layer.provideMerge(layer));

    return Effect.gen(function* () {
      const state = yield* invokeGetWslState;
      assert.equal(state.enabled, false);
      assert.deepEqual(state.distros, []);
      assert.equal(listings, 0);
    }).pipe(Effect.provide(countingLayer));
  });
  it.effect("lists distros for the picker only while WSL is still installed", () => {
    const distros = [{ name: "Debian", isDefault: false, version: 2 as const }];
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        wslBackendEnabled: false,
      }),
      DesktopWslEnvironment.layerTest({ isAvailable: true, distros }),
    );

    return Effect.gen(function* () {
      assert.deepEqual(yield* listWslDistros.handler(undefined), distros);
      const env = yield* DesktopWslEnvironment.DesktopWslEnvironment;
      // WSL was uninstalled after startup, so the cached isAvailable is stale.
      const uninstalled = yield* listWslDistros.handler(undefined).pipe(
        Effect.provideService(DesktopWslEnvironment.DesktopWslEnvironment, {
          ...env,
          checkAvailable: Effect.succeed(false),
          listDistros: Effect.die("must not run wsl.exe"),
        }),
      );
      assert.deepEqual(uninstalled, []);
    }).pipe(Effect.provide(layer));
  });
  it.effect("re-probes WSL before an enabled backend's state read runs wsl.exe", () => {
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        wslBackendEnabled: true,
      }),
      DesktopWslEnvironment.layerTest({ isAvailable: true }),
      layerWslBackend(),
      layerLifecycle([]),
      layerUnusedLifecycleRuntime,
    );

    return Effect.gen(function* () {
      const env = yield* DesktopWslEnvironment.DesktopWslEnvironment;
      // WSL was uninstalled after startup, so the cached isAvailable is stale.
      const state = yield* invokeGetWslState.pipe(
        Effect.provideService(DesktopWslEnvironment.DesktopWslEnvironment, {
          ...env,
          checkAvailable: Effect.succeed(false),
          listDistros: Effect.die("must not run wsl.exe"),
        }),
      );
      assert.equal(state.available, false);
      assert.deepEqual(state.distros, []);
    }).pipe(Effect.provide(layer));
  });
});
