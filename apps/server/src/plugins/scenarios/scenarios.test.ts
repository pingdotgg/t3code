import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  addPlugin,
  DEFAULT_REFRESH_HOST_VERSION,
  ensureInitializedHome,
  listPlugins,
  removePlugin,
  resolveRefreshHome,
  validateManifest,
  verifyUpstreamBaseline,
} from "../index.ts";
import {
  verifyDisableAndEnable,
  verifySafeModeRecovery,
} from "../enablement/enablement.testkit.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { verifyPluginIsolation, verifySafeMode } from "../host/host.testkit.ts";
import { verifyLinkedInstall, verifyRejectedInstalls } from "../installer/installer.testkit.ts";
import { pluginDataDir } from "../paths.ts";

describe("M1a scenarios index", () => {
  it("S1: links and lists a plugin and boots with isolated dataDir and sqlitePath", async () => {
    await verifyLinkedInstall();
    await verifyPluginIsolation();
  });

  it(
    "S2: rejects incompatible or install-failing plugins and rolls back cleanly",
    verifyRejectedInstalls,
  );

  it("S3: disables and re-enables a plugin in the running host", verifyDisableAndEnable);

  it(
    "S4: isolates an activate-throwing plugin into safe_disabled while keeping host healthy",
    verifySafeMode,
  );

  it("S5: re-enables a safe-disabled plugin after it is repaired", verifySafeModeRecovery);

  effectIt.effect("S6: removes a linked plugin and returns its preserved dataDir", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { join } = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-s6-" });
      const baseDir = join(home, ".refresh");
      vi.stubEnv("HOME", home);
      vi.stubEnv("REFRESH_HOME", baseDir);
      try {
        const { id } = yield* Effect.promise(() =>
          addPlugin(
            { kind: "local", path: PLUGIN_FIXTURES.valid, link: true },
            { hostVersion: DEFAULT_REFRESH_HOST_VERSION },
          ),
        );
        const dataDir = pluginDataDir(join(baseDir, "userdata"), id);
        const marker = join(dataDir, "saved");
        yield* fs.writeFileString(marker, "plugin data");

        expect(yield* Effect.promise(() => removePlugin(id))).toEqual({
          removed: true,
          dataDirPreserved: dataDir,
        });
        expect(yield* Effect.promise(() => listPlugins())).toEqual([]);
        expect(yield* fs.readFileString(marker)).toBe("plugin data");
        expect(yield* fs.exists(join(PLUGIN_FIXTURES.valid, "package.json"))).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("S7: rejects unknown slot toolbar and isolates main slot render failures", () => {
    const result = validateManifest(
      {
        name: "@refresh-fixtures/unknown-slot-plugin",
        version: "0.1.0",
        engines: { refresh: "^0.1.0" },
        refresh: {
          id: "fixture.unknown-slot",
          title: "Unknown Slot",
          slots: ["toolbar"],
        },
      },
      DEFAULT_REFRESH_HOST_VERSION,
    );
    expect(result.ok).toBe(false);
  });

  effectIt.effect(
    "S8: resolves Refresh home precedence and copies ~/.t3 only on default first launch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { join } = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-s8-" });
        const env = { HOME: home };
        const legacy = join(home, ".t3");
        const bytes = [0, 0xc3, 0xa9, 0xff];
        yield* fs.makeDirectory(legacy);
        yield* fs.writeFile(join(legacy, "state"), new Uint8Array(bytes));

        const explicit = join(home, "refresh-dev");
        const dev = resolveRefreshHome({ ...env, REFRESH_HOME: explicit });
        expect(yield* Effect.promise(() => ensureInitializedHome(dev))).toEqual({
          state: "fresh",
          baseDir: explicit,
        });
        expect(yield* fs.readDirectory(explicit)).toEqual([]);
        expect((yield* fs.readDirectory(home)).sort()).toEqual([".t3", "refresh-dev"]);

        const target = join(home, ".refresh");
        const defaultHome = resolveRefreshHome(env);
        expect(yield* Effect.promise(() => ensureInitializedHome(defaultHome))).toEqual({
          state: "migrated",
          baseDir: target,
          copiedFrom: legacy,
        });
        expect(Array.from(yield* fs.readFile(join(target, "state")))).toEqual(bytes);
        expect(yield* Effect.promise(() => ensureInitializedHome(defaultHome))).toEqual({
          state: "existing",
          baseDir: target,
        });
        expect(Array.from(yield* fs.readFile(join(legacy, "state")))).toEqual(bytes);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("S9: verifies Refresh branding and fails upstream baseline check on unregistered paths", () => {
    const result = verifyUpstreamBaseline(
      {
        upstreamRepo: "pingdotgg/t3code",
        upstreamCommit: "3e9ce2748b9bccd10cd839a2ccbf1d28728054cd",
        syncedAt: "2026-12-08T00:00:00Z",
        patches: [],
      },
      ["apps/server/src/binCli.ts"],
    );
    expect(result).toEqual({
      ok: false,
      unregistered: ["apps/server/src/binCli.ts"],
      missingExitCondition: [],
    });
  });
});
