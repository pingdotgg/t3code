import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "./DesktopClientSettings.ts";

const clientSettings: ClientSettings = {
  ...DEFAULT_CLIENT_SETTINGS,
  notificationMode: "notifications-and-sound",
  inAppNotificationsEnabled: true,
  appearanceContrast: 100,
  browserDefaultViewport: { _tag: "preset", width: 1024, height: 600, presetId: "nest-hub" },
  browserDefaultZoomFactor: 1.25,
  browserDefaultAppearance: "dark",
  browserRecordingFrameRate: 60,
  browserLinkTarget: "app",
  sideThreadOpenTarget: "main",
  browserAutoShowFloatingPreview: false,
  browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }],
  browserDefaultProfileId: "work",
  confirmQuit: "double-click",
  confirmThreadArchive: true,
  confirmThreadDelete: false,
  confirmThreadUnpin: false,
  diffFilesCollapsed: true,
  diffIgnoreWhitespace: true,
  diffLayout: "stacked",
  environmentIdentificationMode: "artwork",
  favorites: [],
  fontFamilyCode: "",
  fontFamilyComposer: "",
  fontFamilySans: "",
  fontFamilyTerminal: "",
  fontSizeCode: 13,
  fontSizeInterface: 16,
  fontSizePrompt: 14,
  fontSizeTerminal: 12,
  fontSmoothing: true,
  glassOpacity: 80,
  onboardingCompletedAt: null,
  panelAnimationDurationMs: 0,
  proactivePanelsEnabled: true,
  showSkillsInSlashMenu: false,
  persistComposerContextStrip: true,
  providerModelPreferences: {},
  sidebarProjectGroupingMode: "repository_path",
  sidebarProjectGroupingOverrides: {
    "environment-1:/tmp/project-a": "separate",
  },
  sidebarProjectSortOrder: "manual",
  sidebarThreadSortOrder: "created_at",
  boringSidebarEnabled: false,
  boringSidebarMultilineRows: false,
  threadDetailsUsageEnabled: false,
  threadDetailsItems: {},
  threadDetailsOrder: [],
  sidebarRowLayout: {},
  sidebarWorkingShelfEnabled: false,
  loadBalancingEnabled: false,
  loadBalancingWeights: { "environment-1": 75, "environment-2": 0 },
  pullRequestMergeMethodOverrides: {},
  timestampFormat: "24-hour",
  wordWrap: true,
};
const decodeDocument = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

function layer(baseDir: string, appVersion?: string) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "x64",
    appVersion: appVersion ?? "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({ T3CODE_HOME: baseDir }),
      ),
    ),
  );

  return DesktopClientSettings.layer.pipe(
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

const withClientSettings = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopClientSettings.DesktopClientSettings>,
  appVersion?: string,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-client-settings-test-",
    });
    return yield* effect.pipe(Effect.provide(layer(baseDir, appVersion)));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("DesktopClientSettings", () => {
  it.effect.each([{ wrapped: true }, { wrapped: false }])(
    "preserves unknown shared preferences and document shape (wrapped=$wrapped)",
    ({ wrapped }) =>
      withClientSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fs = yield* FileSystem.FileSystem;
          const settings = yield* DesktopClientSettings.DesktopClientSettings;
          const path = environment.clientSettingsPath;
          yield* fs.makeDirectory(environment.stateDir, { recursive: true });
          yield* fs.writeFileString(
            path,
            wrapped
              ? '{"version":3,"settings":{"newFeature":{"value":7},"timestampFormat":"12-hour"}}'
              : '{"newFeature":{"value":7},"timestampFormat":"12-hour"}',
          );
          const current = Option.getOrThrow(yield* settings.get);
          yield* settings.set({ ...current, timestampFormat: "24-hour" });
          const updated = { newFeature: { value: 7 }, timestampFormat: "24-hour" };
          assert.deepEqual(
            yield* decodeDocument(yield* fs.readFileString(path)),
            wrapped ? { version: 3, settings: updated } : updated,
          );
          yield* fs.writeFileString(path, "{broken");
          yield* Effect.flip(settings.set(current));
          assert.equal(yield* fs.readFileString(path), "{broken");
        }),
        "0.1.18-fork.1",
      ),
  );

  it.effect.each([{ label: "permission", reason: "PermissionDenied" }] as const)(
    "preserves saved preferences across $label read failures and retries",
    (failure) =>
      withClientSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const settings = yield* DesktopClientSettings.DesktopClientSettings;
          const savedSettings = {
            ...clientSettings,
            onboardingCompletedAt: "2026-09-05T12:00:00.000Z",
          };
          yield* settings.set(savedSettings);
          const savedContents = yield* fileSystem.readFileString(environment.clientSettingsPath);
          const cause = PlatformError.systemError({
            _tag: failure.reason,
            module: "FileSystem",
            method: "readFileString",
            pathOrDescriptor: environment.clientSettingsPath,
          });
          let failRead = true;
          const retryableSettings = yield* DesktopClientSettings.make.pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fileSystem,
                readFileString: (path) =>
                  Effect.suspend(() =>
                    failRead ? Effect.fail(cause) : fileSystem.readFileString(path),
                  ),
              }),
            ),
          );

          const error = yield* retryableSettings.get.pipe(Effect.flip);
          assert.instanceOf(error, DesktopClientSettings.DesktopClientSettingsReadError);
          assert.equal(error.operation, "read-file");
          assert.equal(error.path, environment.clientSettingsPath);
          assert.strictEqual(error.cause, cause);
          assert.equal(
            yield* fileSystem.readFileString(environment.clientSettingsPath),
            savedContents,
          );

          failRead = false;
          assert.deepEqual(yield* retryableSettings.get, Option.some(savedSettings));
        }),
      ),
  );

  it.effect("loads legacy wrapped client settings documents", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.clientSettingsPath,
          `{
            "settings": {
              "timestampFormat": "12-hour"
            }
          }\n`,
        );

        const persisted = yield* settings.get;
        assert.isTrue(Option.isSome(persisted));
        if (Option.isSome(persisted)) {
          assert.equal(persisted.value.timestampFormat, "12-hour");
        }
      }),
    ),
  );

  it.effect.each([{ label: "malformed JSON", contents: "{not-json" }])(
    "reports $label without treating the settings file as absent",
    (document) =>
      withClientSettings(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const settings = yield* DesktopClientSettings.DesktopClientSettings;
          yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
          yield* fileSystem.writeFileString(environment.clientSettingsPath, document.contents);

          const error = yield* settings.get.pipe(Effect.flip);
          assert.instanceOf(error, DesktopClientSettings.DesktopClientSettingsReadError);
          assert.equal(error.operation, "decode-document");
          assert.equal(error.path, environment.clientSettingsPath);
          assert.instanceOf(error.cause, Schema.SchemaError);
          assert.equal(
            yield* fileSystem.readFileString(environment.clientSettingsPath),
            document.contents,
          );
        }),
      ),
  );

  it.effect("keeps every other setting when one value in the file is unreadable", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.clientSettingsPath,
          `{ "fontSizeCode": 19, "fontSizeInterface": 17 }\n`,
        );

        assert.deepEqual(
          yield* settings.get,
          Option.some({ ...DEFAULT_CLIENT_SETTINGS, fontSizeInterface: 17 }),
        );
      }),
    ),
  );

  it.effect("starts from defaults and saves again after power loss zero-fills the file", () =>
    withClientSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopClientSettings.DesktopClientSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(environment.clientSettingsPath, "\0".repeat(512));

        assert.deepEqual(yield* settings.get, Option.none());

        yield* settings.set(clientSettings);
        assert.deepEqual(yield* settings.get, Option.some(clientSettings));
      }),
    ),
  );
});
