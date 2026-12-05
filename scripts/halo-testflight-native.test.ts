import * as NodeServices from "@effect/platform-node/NodeServices";
import { makeMethods } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import Plist from "plist";
import { expect, it as viteIt } from "vite-plus/test";

import haloTestFlightUpdates from "../apps/mobile/plugins/withHaloTestFlightUpdates.cjs";
import {
  assertGeneratedHaloPlist,
  canonicalWidgetImports,
  verifyArchivedHaloLauncherHashes,
} from "./halo-testflight-native.ts";
import { configureHaloReleaseSigning } from "./lib/halo-testflight-xcode.ts";

const it = makeMethods(viteIt);

it.effect("rejects a stale literal build in the generated widget plist", () =>
  Effect.gen(function* () {
    const result = yield* assertGeneratedHaloPlist(
      "ExpoWidgetsTarget",
      {
        CFBundleShortVersionString: "3.0.0",
        CFBundleVersion: "4",
        ExpoWidgetsAppGroupIdentifier: "group.com.columbuslabs.halo",
        NSExtension: { NSExtensionPointIdentifier: "com.apple.widgetkit-extension" },
      },
      { version: "3.0.0", build: "5" },
    ).pipe(Effect.flip);
    expect(result.message).toMatch(/CFBundleVersion/);
  }),
);

it.effect("checks the sharing plist keeps its build settings substitutions", () =>
  assertGeneratedHaloPlist(
    "expo-sharing-extension",
    {
      CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
      CFBundleShortVersionString: "$(MARKETING_VERSION)",
      CFBundleVersion: "$(CURRENT_PROJECT_VERSION)",
      AppGroupId: "group.com.columbuslabs.halo",
      MainTargetUrlScheme: "halo",
      NSExtension: { NSExtensionPointIdentifier: "com.apple.share-services" },
    },
    { version: "3.0.0", build: "5" },
  ),
);

it.effect("rejects absolute widget imports through a symlink alias before bundling", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "halo-widget-path-" });
    const app = path.join(yield* fs.realPath(temporary), "source");
    const alias = path.join(temporary, "alias");
    const layout = path.join(app, "AgentActivityWidget.tsx");
    yield* fs.makeDirectory(app);
    yield* fs.writeFileString(layout, "export {};\n");
    yield* fs.symlink(app, alias);
    const registry = (initialLayout: string) => ({
      widgets: [{ name: "AgentActivity", initialLayout }],
    });

    const canonical = yield* canonicalWidgetImports(app, registry("./AgentActivityWidget.tsx"));
    expect(canonical).toEqual([{ name: "AgentActivity", initialLayout: layout }]);
    const stale = yield* canonicalWidgetImports(
      app,
      registry(path.join(alias, "AgentActivityWidget.tsx")),
    ).pipe(Effect.flip);
    expect(stale.message).toMatch(/physical path/);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "checks both advertised launcher image hashes on a resumed archive",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const app = yield* fs.makeTempDirectoryScoped({ prefix: "halo-launcher-proof-" });
      const ipad = path.join(app, "AppIcon76x76@2x~ipad.png");
      const primary = (name: string) => ({
        CFBundlePrimaryIcon: { CFBundleIconName: "AppIcon", CFBundleIconFiles: [name] },
      });
      yield* fs.writeFileString(
        path.join(app, "Info.plist"),
        Plist.build({
          CFBundleIcons: primary("AppIcon60x60"),
          "CFBundleIcons~ipad": primary("AppIcon76x76"),
        }),
      );
      yield* fs.writeFileString(path.join(app, "AppIcon60x60@2x.png"), "image");
      yield* fs.writeFileString(ipad, "image");
      const digest = yield* Effect.promise(() =>
        crypto.subtle.digest("SHA-256", new TextEncoder().encode("image")),
      );
      const expected = {
        "AppIcon60x60@2x.png": new Uint8Array(digest).toHex(),
        "AppIcon76x76@2x~ipad.png": new Uint8Array(digest).toHex(),
      };
      yield* verifyArchivedHaloLauncherHashes(app, expected);
      yield* fs.writeFileString(ipad, "stale image");
      const stale = yield* verifyArchivedHaloLauncherHashes(app, expected).pipe(Effect.flip);
      expect(stale.message).toMatch(/AppIcon76x76/);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("adds the TestFlight updates CocoaPods hook exactly once", () => {
  const { configureTestFlightUpdatesPodfile } = haloTestFlightUpdates;
  const podfile =
    "target 'Halo' do\n  post_install do |installer|\n    react_native_post_install(installer)\n  end\nend\n";
  const updated = configureTestFlightUpdatesPodfile(podfile);
  expect(updated).toContain('target.name == "EXUpdates"');
  expect(updated).toContain('configuration.build_settings["SKIP_BUNDLING"] = "YES"');
  expect(configureTestFlightUpdatesPodfile(updated)).toBe(updated);
  expect(() => configureTestFlightUpdatesPodfile("target 'Halo' do\nend\n")).toThrow(
    "post_install",
  );
  expect(() =>
    haloTestFlightUpdates({ name: "Halo", slug: "halo", updates: { enabled: true } }),
  ).toThrow("requires Expo updates to be disabled");
});

it("configures Release signing and refuses a stale app bundle ID", () => {
  const release: Record<string, string> = {
    PRODUCT_BUNDLE_IDENTIFIER: "com.columbuslabs.halo",
    PROVISIONING_PROFILE: "old",
  };
  const debug = { CODE_SIGN_STYLE: "Automatic" };
  const project = {
    hash: {
      project: {
        objects: {
          PBXNativeTarget: {
            app: {
              name: "Halo",
              buildConfigurationList: "appConfig",
              buildPhases: [{ value: "bundle" }],
            },
          },
          PBXShellScriptBuildPhase: {
            bundle: { name: "Bundle React Native code and images", alwaysOutOfDate: 1 },
          },
          XCConfigurationList: {
            appConfig: { buildConfigurations: [{ value: "debug" }, { value: "release" }] },
          },
          XCBuildConfiguration: {
            debug: { name: "Debug", buildSettings: debug },
            release: { name: "Release", buildSettings: release },
          },
        },
      },
    },
    writeSync: () => "signed",
  };
  const options = { team: "team", certificate: "certificate", version: "3.0.0", build: "42" };
  const targets = [{ target: "Halo", id: "com.columbuslabs.halo", profile: "App Store Profile" }];
  expect(configureHaloReleaseSigning(project, targets, options)).toBe("signed");
  expect(release).toMatchObject({
    CODE_SIGN_STYLE: "Manual",
    PROVISIONING_PROFILE_SPECIFIER: '"App Store Profile"',
    CURRENT_PROJECT_VERSION: "42",
  });
  expect(release).not.toHaveProperty("PROVISIONING_PROFILE");
  expect(debug.CODE_SIGN_STYLE).toBe("Automatic");
  expect(() =>
    configureHaloReleaseSigning(project, [{ ...targets[0]!, id: "wrong" }], options),
  ).toThrow("Wrong Release bundle identifier");
});
