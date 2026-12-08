import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import {
  copiedSecretFileNames,
  DesktopProfiles,
  layer as desktopProfilesLayer,
  selectCopiedServerSettings,
  uniqueProfileId,
} from "./DesktopProfiles.ts";

const source = {
  providerInstances: { claude: {} },
  secretProviders: { vault: {} },
  defaultRuntimeMode: "approval-required",
  defaultModelSelection: { provider: "claude" },
  mcpServers: { linear: {} },
  defaultTheme: "nord",
  projectSettingsOverrides: { "project-1": {} },
  environmentName: "Work laptop",
};

describe("selectCopiedServerSettings", () => {
  it("keeps provider accounts even when starting from scratch", () => {
    expect(selectCopiedServerSettings(source, new Set())).toEqual({
      providerInstances: { claude: {} },
      secretProviders: { vault: {} },
    });
  });

  it("copies only the chosen sections and never another profile's projects or identity", () => {
    expect(selectCopiedServerSettings(source, new Set(["rules", "mcp"]))).toEqual({
      providerInstances: { claude: {} },
      secretProviders: { vault: {} },
      defaultRuntimeMode: "approval-required",
      mcpServers: { linear: {} },
    });
  });
});

describe("copiedSecretFileNames", () => {
  it("copies the secrets copied settings reference, never this install's identity", () => {
    const files = [
      "provider-env-claude-ANTHROPIC_API_KEY.bin",
      "mcp-env-bGluZWFy-env-VE9LRU4.bin",
      "simlock-device-host-mac-token.bin",
      "server-signing-key.bin",
      "cloud-link-ed25519-key-pair.bin",
      "provider-env-claude-ANTHROPIC_API_KEY.bin.tmp",
    ];
    expect(copiedSecretFileNames(files, ["providerInstances", "easDeviceHosts"])).toEqual([
      "provider-env-claude-ANTHROPIC_API_KEY.bin",
    ]);
    expect(copiedSecretFileNames(files, ["mcpServers", "simlockDeviceHosts"])).toEqual([
      "mcp-env-bGluZWFy-env-VE9LRU4.bin",
      "simlock-device-host-mac-token.bin",
    ]);
  });
});

describe("uniqueProfileId", () => {
  it("never reuses the default profile's id or a taken one", () => {
    expect(uniqueProfileId("Clientes Ñandú", new Set())).toBe("clientes-nandu");
    expect(uniqueProfileId("Default", new Set())).toBe("profile");
    expect(uniqueProfileId("Trabajo", new Set(["trabajo", "trabajo-2"]))).toBe("trabajo-3");
  });
});

describe("DesktopProfiles.remove", () => {
  it.effect("keeps a profile whose home still holds worktrees", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-profiles-test-" });
      yield* Effect.gen(function* () {
        const profiles = yield* DesktopProfiles;
        const create = (name: string) =>
          profiles.create({ name, color: "#14b8a6", copyFromProfileId: null, copy: [] });
        const removeReason = (id: string) =>
          profiles.remove(id).pipe(
            Effect.as("removed"),
            Effect.catch((error) => Effect.succeed(error.reason)),
          );

        const inDefaultFolder = yield* create("Default folder");
        yield* fs.makeDirectory(path.join(inDefaultFolder.homePath, "worktrees", "app", "wt-1"), {
          recursive: true,
        });
        assert.equal(yield* removeReason(inDefaultFolder.id), "has-worktrees");

        // A custom worktrees folder can sit inside the home too, under any project name.
        const inCustomFolder = yield* create("Custom folder");
        const custom = path.join(inCustomFolder.homePath, "my-worktrees");
        yield* fs.makeDirectory(path.join(custom, ".app", "wt-1"), { recursive: true });
        yield* fs.writeFileString(
          path.join(inCustomFolder.homePath, "userdata", "settings.json"),
          JSON.stringify({ worktreesDirectory: custom }),
        );
        assert.equal(yield* removeReason(inCustomFolder.id), "has-worktrees");

        const unreadableSettings = yield* create("Unreadable settings");
        yield* fs.writeFileString(
          path.join(unreadableSettings.homePath, "userdata", "settings.json"),
          "{ not json",
        );
        assert.equal(yield* removeReason(unreadableSettings.id), "has-worktrees");

        const clean = yield* create("Clean");
        assert.equal(yield* removeReason(clean.id), "removed");
        assert.isFalse(yield* fs.exists(clean.homePath));
      }).pipe(
        Effect.provide(
          desktopProfilesLayer.pipe(
            Layer.provide(
              DesktopEnvironment.layer({
                dirname: "/repo/apps/desktop/src",
                homeDirectory: baseDir,
                platform: "darwin",
                processArch: "x64",
                appVersion: "1.2.3",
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
              ),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
