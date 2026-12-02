import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { resolveCliShimTarget } from "./DesktopCliShim.ts";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/Y3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/Y3 Code.app/Contents/Resources",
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

  it.effect("resolves the macOS CLI and accessibility worker outside ASAR", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({ isPackaged: true });
      assert.deepEqual(resolveCliShimTarget(environment, "/not/used"), {
        kind: "node",
        executable: `${environment.resourcesPath}/runtime/node`,
        entry: `${environment.resourcesPath}/node-sidecar/apps/server/dist/bin.mjs`,
      });
      const workerPath = `${environment.appPath}/apps/desktop/dist-electron/snapShot/SnapShotAccessibilityWorker.cjs`;
      const launch = DesktopEnvironment.resolveDesktopNodeWorker({
        ...environment,
        workerPath,
        env: { ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--trace-warnings", HOME: "/Users/alice" },
      });
      assert.equal(launch.execPath, `${environment.resourcesPath}/runtime/node`);
      assert.equal(
        launch.workerPath,
        `${environment.resourcesPath}/node-sidecar/apps/desktop/dist-electron/snapShot/SnapShotAccessibilityWorker.cjs`,
      );
      assert.deepEqual(launch.env, { HOME: "/Users/alice" });
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );
});
