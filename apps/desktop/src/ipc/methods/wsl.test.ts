import { DesktopWslStateSchema } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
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
import { getWslState, setWslBackendEnabled, setWslDistro, setWslOnly } from "./wsl.ts";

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

const UBUNTU = [{ name: "Ubuntu", isDefault: true, version: 2 as const }];

// The real WSL environment on a Windows host whose WSL install the test can remove and restore.
function layerWindowsWslHost(host: { installed: boolean; wslRuns: number }) {
  const exited = (code: number) =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        stdout:
          code === 0
            ? Stream.make(
                new Uint8Array(
                  Buffer.from(
                    "\ufeff  NAME      STATE      VERSION\r\n* Ubuntu    Running    2\r\n",
                    "utf16le",
                  ),
                ),
              )
            : Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    );
  const spawner = ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand") return Effect.die("unexpected piped command");
    if (command.command === "wsl.exe") {
      host.wslRuns += 1;
      // Without WSL, the System32 stub exits non-zero after prompting to install WSL.
      return exited(host.installed ? 0 : 1);
    }
    const servicesRoot = command.args.at(-1) === "HKLM\\SYSTEM\\CurrentControlSet\\Services";
    return exited(servicesRoot || host.installed ? 0 : 1);
  });
  return DesktopWslEnvironment.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          DesktopEnvironment.DesktopEnvironment,
          Effect.map(Path.Path, (path) =>
            DesktopEnvironment.DesktopEnvironment.of({
              platform: "win32",
              path,
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
        ),
        FileSystem.layerNoop({
          exists: (file) => Effect.succeed(file === "/windows/System32/wsl.exe"),
        }),
        DesktopManagedPolicy.layerTest(),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HostProcess.Environment, { WINDIR: "/windows" }),
      ),
    ),
    Layer.provide(Path.layer),
  );
}

describe("WSL IPC", () => {
  it.effect("stops running wsl.exe once WSL is uninstalled while Desktop is open", () => {
    const host = { installed: true, wslRuns: 0 };
    const layer = Layer.mergeAll(
      DesktopAppSettings.layerTest(),
      layerWindowsWslHost(host),
      layerWslBackend(),
      layerLifecycle([]),
      layerUnusedLifecycleRuntime,
    );

    return Effect.gen(function* () {
      const wsl = yield* DesktopWslEnvironment.DesktopWslEnvironment;
      // With the backend still off, Settings lists distros so the user can pick one to enable.
      const installed = yield* invokeGetWslState;
      assert.deepEqual([installed.enabled, installed.available], [false, true]);
      assert.deepEqual(installed.distros, UBUNTU);

      host.installed = false;
      const uninstalled = yield* invokeGetWslState;
      assert.deepEqual([uninstalled.available, uninstalled.distros], [false, []]);
      assert.equal(host.wslRuns, 1);
      assert.isFalse(yield* wsl.isAvailable);

      host.installed = true;
      const enabled = yield* invokeSetWslBackendEnabled(true);
      assert.deepEqual([enabled.enabled, enabled.available], [true, true]);
      assert.deepEqual(enabled.distros, UBUNTU);
      // The running primary is still Windows, so the CLI keeps targeting it until a relaunch.
      assert.isFalse(yield* wsl.isAvailable);

      // Backend restarts read the cached availability, so a failed wsl.exe must clear it too.
      host.installed = false;
      yield* Effect.flip(wsl.probeDistros);
      assert.isFalse(yield* wsl.isAvailable);
      assert.equal(host.wslRuns, 3);
    }).pipe(Effect.provide(layer));
  });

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
});
