import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import { resolveUserDataPath } from "./DesktopUserData.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
  pathLayer = NodePath.layerPosix,
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, pathLayer, DesktopConfig.layerTest(env))),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect.each([
    {
      platform: "darwin",
      home: "/Users/alice",
      profile: "/Users/alice/Library/Application Support/t3code-v2",
    },
    { platform: "linux", home: "/home/alice", profile: "/home/alice/.config/t3code-v2" },
    {
      platform: "win32",
      home: "C:\\Users\\Alice",
      profile: "C:\\Users\\Alice\\AppData\\Roaming\\t3code-v2",
    },
  ] as const)(
    "reuses the packaged $platform profile while keeping the fork launcher private",
    ({ platform, home, profile }) =>
      Effect.gen(function* () {
        const pathLayer = platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix;
        const input = {
          platform,
          homeDirectory: home,
          isPackaged: true,
          appVersion: "0.1.18-fork.1",
        };
        const desktop = yield* DesktopEnvironment.DesktopEnvironment.pipe(
          Effect.provide(layerEnvironment(input, {}, pathLayer)),
        );
        assert.isTrue(desktop.inPlaceDesktop);
        assert.equal(desktop.displayName, "AK Code (Beta)");
        assert.equal(
          desktop.desktopSettingsPath,
          desktop.path.join(home, ".t3", "userdata", "desktop-settings.json"),
        );
        assert.equal(
          yield* resolveUserDataPath(desktop).pipe(
            Effect.provide(Layer.merge(NodeServices.layer, pathLayer)),
          ),
          profile,
        );
        assert.equal(
          DesktopCliShim.launcherPath(desktop),
          desktop.path.join(home, ".t3", "bin", "fork", platform === "win32" ? "t3.cmd" : "t3"),
        );
      }),
  );

  it.effect("respects the existing custom home and an explicit isolated launch", () =>
    Effect.gen(function* () {
      const input = { isPackaged: true, appVersion: "0.1.18-fork.1" };
      const home = { T3CODE_HOME: "/data/T3 Code" };
      const desktop = yield* makeEnvironment(input, home);
      assert.equal(desktop.stateDir, "/data/T3 Code/userdata");
      assert.isTrue(desktop.inPlaceDesktop);
      const isolated = yield* makeEnvironment(input, { ...home, T3CODE_DESKTOP_IN_PLACE: "false" });
      assert.isFalse(isolated.inPlaceDesktop);
      assert.equal(DesktopCliShim.launcherPath(isolated), "/data/T3 Code/bin/t3");
      assert.isFalse((yield* makeEnvironment({ isPackaged: true })).inPlaceDesktop);
      assert.isFalse(
        (yield* makeEnvironment(input, { VITE_DEV_SERVER_URL: "http://localhost:5173" }))
          .inPlaceDesktop,
      );
    }),
  );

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

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );

  // regression: #67749
  it.effect("expands a home-relative T3CODE_HOME the way the server does", () =>
    Effect.gen(function* () {
      const nested = yield* makeEnvironment({}, { T3CODE_HOME: "~/t3-data" });
      const bare = yield* makeEnvironment({}, { T3CODE_HOME: "~" });

      assert.equal(nested.stateDir, "/Users/alice/t3-data/userdata");
      assert.equal(bare.stateDir, "/Users/alice/userdata");
      // The AppImage link handler starts the app with this one.
      assert.deepEqual(nested.configuredT3Home, Option.some("/Users/alice/t3-data"));
    }),
  );

  it.effect("ignores a relative XDG_CONFIG_HOME", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment(
        { platform: "linux", homeDirectory: "/home/alice" },
        { XDG_CONFIG_HOME: "config" },
      );

      assert.equal(environment.appDataDirectory, "/home/alice/.config");
    }),
  );

  it.effect("opens the folder picker in a folder whose name ends in a space", () =>
    Effect.gen(function* () {
      const { resolvePickFolderDefaultPath } = yield* makeEnvironment();

      for (const [initialPath, expected] of [
        ["/Users/alice/project ", Option.some("/Users/alice/project ")],
        ["~/project ", Option.some("/Users/alice/project ")],
        ["   ", Option.none()],
      ] as const) {
        assert.deepEqual(resolvePickFolderDefaultPath({ initialPath }), expected);
      }
    }),
  );
});
