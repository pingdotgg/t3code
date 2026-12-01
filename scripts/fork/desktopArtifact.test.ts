import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  createBuildConfig,
  DESKTOP_EXTRA_RESOURCES,
  MAC_APPLE_SPEECH_EXTRA_RESOURCES,
} from "../build-desktop-artifact.ts";
import { LOCAL_DOMAIN_LISTENER_EXTRA_RESOURCE } from "./desktopArtifact.ts";

const macDmgConfig = (env: Record<string, string>) =>
  createBuildConfig("mac", "dmg", "0.1.13", false, false, undefined, undefined).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

it.layer(NodeServices.layer)("fork desktop artifact", (it) => {
  it.effect("disables ad-hoc Darwin fuse re-signing when TANDEM_MAC_SIGN_IDENTITY is set", () =>
    Effect.gen(function* () {
      const selfSigned = yield* macDmgConfig({ TANDEM_MAC_SIGN_IDENTITY: "Tandem Code Signing" });
      const unsigned = yield* macDmgConfig({});

      assert.deepEqual(selfSigned.electronFuses, {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
      assert.nestedPropertyVal(selfSigned, "mac.identity", "Tandem Code Signing");
      // Without audio-input the hardened runtime silently denies voice input.
      const { entitlements } = selfSigned.mac as { readonly entitlements: string };
      const plist = yield* (yield* FileSystem.FileSystem).readFileString(entitlements);
      assert.include(plist, "com.apple.security.device.audio-input");
      assert.deepEqual(unsigned.electronFuses, {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: true,
      });
      assert.notNestedProperty(unsigned, "mac.identity");
      assert.deepStrictEqual(unsigned.extraResources, [
        ...DESKTOP_EXTRA_RESOURCES,
        LOCAL_DOMAIN_LISTENER_EXTRA_RESOURCE,
        ...MAC_APPLE_SPEECH_EXTRA_RESOURCES,
      ]);
    }),
  );

  it.effect("leaves signed macOS builds to the real signing identity", () =>
    Effect.gen(function* () {
      const signed = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.1.13",
        true,
        false,
        undefined,
        undefined,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { TANDEM_MAC_SIGN_IDENTITY: "Tandem Code Signing" } }),
          ),
        ),
      );

      assert.notNestedProperty(signed, "mac.identity");
    }),
  );
});
