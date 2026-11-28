import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { createBuildConfig, resolveDesktopProductName } from "./build-desktop-artifact.ts";

it.layer(NodeServices.layer)("fork release desktop build", (it) => {
  it("keeps the fork product name for stable and nightly versions", () => {
    for (const version of ["0.1.12", "0.1.12-nightly.20261121.33"]) {
      assert.equal(resolveDesktopProductName(version, true), "T3 Code Fork");
    }
    assert.equal(
      resolveDesktopProductName("0.1.12-nightly.20261121.33", false),
      "T3 Code (Nightly)",
    );
  });

  it.effect("signs the fork with its release certificate after Electron fuses are applied", () =>
    Effect.gen(function* () {
      const macConfig = (signed: boolean, env: Record<string, string>) =>
        createBuildConfig("mac", "dmg", "1.2.3", signed, false, undefined, undefined).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        );
      const configured = { T3CODE_DESKTOP_MAC_SELF_SIGN_P12: "cDEy" };
      const unsigned = yield* macConfig(false, {});
      const fork = yield* macConfig(false, configured);
      assert.match(String(fork.afterPack), /scripts\/prepare-server-compile-cache\.cjs$/);
      assert.propertyVal(fork.electronFuses, "resetAdHocDarwinSignature", false);
      assert.propertyVal(fork.electronFuses, "enableNodeCliInspectArguments", false);
      assert.propertyVal(fork.mac, "identity", "-");
      assert.propertyVal(fork.mac, "notarize", false);
      assert.match(
        String(Object.getOwnPropertyDescriptor(fork.mac, "sign")?.value),
        /scripts\/self-sign-macos\.ts$/,
      );
      assert.propertyVal(unsigned.electronFuses, "resetAdHocDarwinSignature", true);
      assert.notProperty(unsigned.mac, "sign");
      assert.match(
        String(
          Object.getOwnPropertyDescriptor((yield* macConfig(true, configured)).mac, "sign")?.value,
        ),
        /scripts\/sign-macos\.ts$/,
      );
      assert.notProperty(
        (yield* macConfig(false, { T3CODE_DESKTOP_MAC_SELF_SIGN_P12: " " })).mac,
        "sign",
      );
    }),
  );

  it.effect("points the nightly update feed at the fork repository", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.1.12-nightly.20261121.33",
        false,
        false,
        undefined,
        undefined,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "BarretoDiego/t3code" } }),
          ),
        ),
      );
      assert.deepStrictEqual(config.publish, [
        {
          provider: "github",
          owner: "BarretoDiego",
          repo: "t3code",
          releaseType: "prerelease",
          channel: "nightly",
        },
      ]);
    }),
  );
});
