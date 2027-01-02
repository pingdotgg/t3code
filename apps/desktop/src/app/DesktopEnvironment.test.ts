import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import { resolveDesktopBaseDir } from "./DesktopStatePaths.ts";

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

      assert.equal(development.stateDir, "/Users/alice/.t3/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3/userdata");
    }),
  );

  // regression: #67749
  it.effect("expands a home-relative T3CODE_HOME the way the server does", () =>
    Effect.gen(function* () {
      const nested = yield* makeEnvironment({}, { T3CODE_HOME: "~/t3-data" });
      const bare = yield* makeEnvironment({}, { T3CODE_HOME: "~" });
      const relative = yield* makeEnvironment({}, { T3CODE_HOME: "./work-profile" });
      const expectedRelative = relative.path.resolve("./work-profile");
      const packagedRelative = yield* makeEnvironment(
        { isPackaged: true },
        { T3CODE_HOME: "./work-profile" },
      );
      const trailingSpace = yield* makeEnvironment({}, { T3CODE_HOME: "/work/profile /" });
      const relativeTrailingSpace = yield* makeEnvironment({}, { T3CODE_HOME: "./work-profile /" });
      const expectedRelativeTrailingSpace = `${relativeTrailingSpace.path.resolve("./work-profile /")}${relativeTrailingSpace.path.sep}`;
      const packagedRelativeTrailingSpace = yield* makeEnvironment(
        { isPackaged: true },
        { T3CODE_HOME: "./work-profile /" },
      );

      assert.equal(nested.stateDir, "/Users/alice/t3-data/userdata");
      assert.equal(bare.stateDir, "/Users/alice/userdata");
      // The AppImage link handler starts the app with this one.
      assert.deepEqual(nested.configuredT3Home, Option.some("/Users/alice/t3-data"));
      assert.equal(relative.baseDir, expectedRelative);
      assert.equal(relative.stateDir, relative.path.join(expectedRelative, "userdata"));
      assert.deepEqual(relative.configuredT3Home, Option.some(expectedRelative));
      assert.equal(packagedRelative.baseDir, "/Users/alice/work-profile");
      assert.equal(packagedRelative.stateDir, "/Users/alice/work-profile/userdata");
      assert.deepEqual(packagedRelative.configuredT3Home, Option.some("/Users/alice/work-profile"));
      assert.notEqual(packagedRelative.baseDir, expectedRelative);
      assert.equal(trailingSpace.baseDir, "/work/profile /");
      assert.equal(trailingSpace.stateDir, "/work/profile /userdata");
      assert.deepEqual(trailingSpace.configuredT3Home, Option.some("/work/profile /"));
      assert.equal(relativeTrailingSpace.baseDir, expectedRelativeTrailingSpace);
      assert.equal(
        relativeTrailingSpace.stateDir,
        relativeTrailingSpace.path.join(expectedRelativeTrailingSpace, "userdata"),
      );
      assert.deepEqual(
        relativeTrailingSpace.configuredT3Home,
        Option.some(expectedRelativeTrailingSpace),
      );
      assert.equal(packagedRelativeTrailingSpace.baseDir, "/Users/alice/work-profile /");
      assert.equal(packagedRelativeTrailingSpace.stateDir, "/Users/alice/work-profile /userdata");
      assert.deepEqual(
        packagedRelativeTrailingSpace.configuredT3Home,
        Option.some("/Users/alice/work-profile /"),
      );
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

  it.effect(
    "resolves packaged relative T3CODE_HOME paths that climb above a symlinked home against the physical parent",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-desktop-env-symlink-home-",
        });
        const physicalRoot = yield* fileSystem.realPath(tempDir);
        const physicalParent = `${physicalRoot}/mnt/people`;
        const physicalHome = `${physicalParent}/alice`;
        const physicalOtherHome = `${physicalParent}/bob`;
        const linkParent = `${physicalRoot}/home`;
        const symlinkHome = `${linkParent}/alice`;
        const renamedSymlinkHome = `${linkParent}/renamed`;
        yield* fileSystem.makeDirectory(physicalHome, { recursive: true });
        yield* fileSystem.makeDirectory(physicalOtherHome, { recursive: true });
        yield* fileSystem.makeDirectory(linkParent, { recursive: true });
        yield* fileSystem.symlink(physicalHome, symlinkHome);
        yield* fileSystem.symlink(physicalOtherHome, renamedSymlinkHome);

        const parentProfile = yield* makeEnvironment(
          { platform: "linux", isPackaged: true, homeDirectory: symlinkHome },
          { T3CODE_HOME: "../work-profile" },
        );
        const nestedClimb = yield* makeEnvironment(
          { platform: "linux", isPackaged: true, homeDirectory: symlinkHome },
          { T3CODE_HOME: "sub/../../work-profile" },
        );
        const trailingSpace = yield* makeEnvironment(
          { platform: "linux", isPackaged: true, homeDirectory: symlinkHome },
          { T3CODE_HOME: "../profile /" },
        );
        const differentBasename = yield* makeEnvironment(
          { platform: "linux", isPackaged: true, homeDirectory: renamedSymlinkHome },
          { T3CODE_HOME: "../renamed/work-profile" },
        );
        const childProfile = yield* makeEnvironment(
          { platform: "linux", isPackaged: true, homeDirectory: symlinkHome },
          { T3CODE_HOME: "./work-profile" },
        );
        const devParentProfile = yield* makeEnvironment(
          { platform: "linux", isPackaged: false, homeDirectory: symlinkHome },
          { T3CODE_HOME: "../work-profile" },
        );

        const expectedWorkProfile = `${physicalParent}/work-profile`;
        const expectedTrailingSpace = `${physicalParent}/profile /`;
        assert.equal(parentProfile.baseDir, expectedWorkProfile);
        assert.equal(parentProfile.stateDir, `${expectedWorkProfile}/userdata`);
        assert.deepEqual(parentProfile.configuredT3Home, Option.some(expectedWorkProfile));
        assert.notEqual(parentProfile.baseDir, `${linkParent}/work-profile`);

        assert.equal(nestedClimb.baseDir, expectedWorkProfile);
        assert.equal(trailingSpace.baseDir, expectedTrailingSpace);
        assert.deepEqual(trailingSpace.configuredT3Home, Option.some(expectedTrailingSpace));

        assert.equal(differentBasename.baseDir, `${physicalParent}/renamed/work-profile`);
        assert.notEqual(differentBasename.baseDir, `${linkParent}/renamed/work-profile`);

        assert.equal(childProfile.baseDir, `${symlinkHome}/work-profile`);
        assert.equal(devParentProfile.baseDir, devParentProfile.path.resolve("../work-profile"));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps packaged relative T3CODE_HOME anchored to the Windows home spelling instead of following a junction",
    () =>
      Effect.gen(function* () {
        const winPath = yield* Path.Path;
        const junctionHome = "C:\\Users\\alice";
        const junctionTarget = "D:\\Profiles\\alice";
        let realPathCalls = 0;
        const realPath = (path: string) => {
          realPathCalls += 1;
          return path === junctionHome ? junctionTarget : path;
        };

        for (const relativeHome of ["..\\work-profile", "../work-profile"]) {
          assert.equal(
            resolveDesktopBaseDir({
              homeDirectory: junctionHome,
              isPackaged: true,
              joinPath: winPath.join,
              resolvePath: winPath.resolve,
              realPath,
              t3Home: Option.some(relativeHome),
            }),
            "C:\\Users\\work-profile",
          );
        }
        assert.equal(realPathCalls, 0);
      }).pipe(Effect.provide(NodePath.layerWin32)),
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
