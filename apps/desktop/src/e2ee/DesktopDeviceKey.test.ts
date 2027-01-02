import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopDeviceKey from "./DesktopDeviceKey.ts";

// Hosts refuse this app's sessions under another key, so a launch must find the one it saved.
it.effect("keeps one encrypted key across launches, and none the system can't protect", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-device-key-test-" });
    const launch = (encryptionAvailable: boolean) =>
      DesktopDeviceKey.load.pipe(
        Effect.map(Option.map((device) => device.keyPem)),
        Effect.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
              isEncryptionAvailable: Effect.succeed(encryptionAvailable),
              encryptString: (value) => Effect.succeed(Buffer.from(value).reverse()),
              decryptString: (value) =>
                Effect.succeed(Buffer.from(value).reverse().toString("utf8")),
              selectedStorageBackend: Effect.succeedNone,
            }),
            DesktopEnvironment.layer({
              dirname: "/repo/apps/desktop/src",
              homeDirectory: baseDir,
              platform: "darwin",
              processArch: "arm64",
              appVersion: "1.2.3",
              appPath: "/repo",
              isPackaged: true,
              resourcesPath: "/missing/resources",
              runningUnderArm64Translation: false,
            }).pipe(Layer.provide(DesktopConfig.layerTest({ T3CODE_HOME: baseDir }))),
          ),
        ),
      );

    assert.isTrue(Option.isNone(yield* launch(false)));
    const first = yield* launch(true);
    assert.isTrue(Option.isSome(first));
    assert.deepStrictEqual(yield* launch(true), first);
  }).pipe(Effect.provide(NodeServices.layer)),
);
