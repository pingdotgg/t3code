import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { writeDataSource, IN_PLACE_MODE } from "@l3tools/shared/dataHome";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// @effect-diagnostics-next-line nodeBuiltinImport:off - a real home holds the data-source pointer.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/L3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/L3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.l3/dev");
      assert.equal(production.stateDir, "/Users/alice/.l3/userdata");
      assert.equal(development.desktopStateDir, "/Users/alice/.l3/dev/desktop");
      assert.equal(production.desktopStateDir, "/Users/alice/.l3/desktop");
      assert.equal(
        production.savedEnvironmentRegistryPath,
        "/Users/alice/.l3/desktop/saved-environments.json",
      );
    }),
  );

  it.effect("keeps desktop files in L3's home when the upstream data is used in place", () =>
    Effect.gen(function* () {
      const homeDirectory = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/l3-desktop-env-`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(homeDirectory, { recursive: true, force: true })),
      );
      const legacyHome = `${homeDirectory}/upstream`;
      writeDataSource(homeDirectory, IN_PLACE_MODE, legacyHome);

      const environment = yield* makeEnvironment({ homeDirectory });

      assert.equal(environment.baseDir, legacyHome);
      assert.equal(environment.stateDir, `${legacyHome}/userdata`);
      assert.equal(environment.serverSettingsPath, `${legacyHome}/userdata/settings.json`);
      assert.equal(environment.desktopStateDir, `${homeDirectory}/.l3/desktop`);
      assert.equal(
        environment.desktopSettingsPath,
        `${homeDirectory}/.l3/desktop/desktop-settings.json`,
      );
    }).pipe(Effect.scoped),
  );
});
