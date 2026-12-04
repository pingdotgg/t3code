import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../../wsl/DesktopWslEnvironment.ts";
import { pickFolder } from "./window.ts";

const runningInstance = (
  id: string,
  runningDistro: string,
): DesktopBackendManager.DesktopBackendInstance => ({
  id: DesktopBackendManager.BackendInstanceId(id),
  label: Effect.succeed(id),
  start: Effect.void,
  stop: () => Effect.void,
  currentConfig: Effect.succeedSome({
    executablePath: "wsl.exe",
    args: [],
    entryPath: "/app/bin.mjs",
    cwd: "/app",
    env: {},
    extendEnv: false,
    bootstrap: {
      mode: "desktop",
      noBrowser: true,
      port: 3774,
      host: "0.0.0.0",
      desktopBootstrapToken: "bootstrap-token",
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    },
    bootstrapDelivery: "stdin",
    httpBaseUrl: new URL("http://127.0.0.1:3774"),
    captureOutput: true,
    preflightFailure: Option.none(),
    runningDistro,
  } satisfies DesktopBackendManager.DesktopBackendStartConfig),
  snapshot: Effect.succeed({
    desiredRunning: true,
    ready: true,
    activePid: Option.some(1),
    restartAttempt: 0,
    restartScheduled: false,
  }),
  waitForReady: () => Effect.succeed(true),
});

const pick = (
  targetEnvironmentId: string,
  selectedFolder: string,
  {
    instances = [runningInstance("wsl:default", "Ubuntu"), runningInstance("wsl:Debian", "Debian")],
    wslOnly = false,
  } = {},
) =>
  pickFolder.handler({ targetEnvironmentId }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: "win32",
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.mock(ElectronDialog.ElectronDialog)({
          pickFolder: () => Effect.succeedSome(selectedFolder),
        }),
        Layer.mock(ElectronWindow.ElectronWindow)({ focusedMainOrFirst: Effect.succeedNone }),
        DesktopBackendPool.layerTest(instances),
        DesktopAppSettings.layerTest({
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          localEnvironmentEnabled: true,
          wslBackendEnabled: true,
          wslOnly,
        }),
        // Debian became the Windows default after the wsl:default backend started on Ubuntu.
        DesktopWslEnvironment.layerTest({
          isAvailable: true,
          distros: [
            { name: "Ubuntu", isDefault: false, version: 2 },
            { name: "Debian", isDefault: true, version: 2 },
          ],
        }),
      ),
    ),
  );

describe("pickFolder WSL routing", () => {
  it.effect("returns a Linux path only for a folder in the target backend's running distro", () =>
    Effect.gen(function* () {
      const debian = "\\\\wsl$\\Debian\\tmp\\demo";
      assert.strictEqual(yield* pick("wsl:default", debian), debian);
      assert.strictEqual(
        yield* pick("wsl:default", "\\\\wsl.localhost\\ubuntu\\tmp\\demo"),
        "/tmp/demo",
      );
      assert.strictEqual(yield* pick("wsl:Debian", debian), "/tmp/demo");
      const spaced = "\\\\wsl$\\Debian Dev\\tmp\\demo";
      assert.strictEqual(yield* pick("wsl:default", spaced), spaced);
    }),
  );

  it.effect("keeps the UNC path when the target backend's distro is unknown", () =>
    Effect.gen(function* () {
      const arch = "\\\\wsl$\\Arch\\tmp\\demo";
      assert.strictEqual(yield* pick("wsl:Arch", arch), arch);
    }),
  );

  it.effect("uses the primary backend's distro in WSL-only mode", () =>
    Effect.gen(function* () {
      const primaryOnly = { instances: [runningInstance("primary", "Ubuntu")], wslOnly: true };
      const debian = "\\\\wsl$\\Debian\\tmp\\demo";
      assert.strictEqual(yield* pick("wsl:Ubuntu", debian, primaryOnly), debian);
      assert.strictEqual(
        yield* pick("wsl:Ubuntu", "\\\\wsl$\\Ubuntu\\tmp\\demo", primaryOnly),
        "/tmp/demo",
      );
    }),
  );
});
