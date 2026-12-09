import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ActivePluginDescriptor,
  isPluginNotImplementedError,
  PatchRegistryEntry,
  PLUGIN_API_ROUTE_PREFIX,
  pluginApiRoutePath,
  PluginBootReport,
  pluginClientRoutePath,
  pluginConfigEndpointPath,
  PluginConfigReadResponse,
  PluginConfigWriteRequest,
  PluginInstallRecord,
  PluginRegistryDocument,
  PluginSlotKind,
  RefreshPluginManifest,
  UpstreamBaselineFile,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { satisfiesRefreshEngineRange } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { makeCli } from "../../binCli.ts";
import {
  DEFAULT_REFRESH_HOST_VERSION,
  pluginConfigPath,
  pluginDataDir,
  pluginInstallDir,
  pluginPackageDir,
  pluginRegistryPath,
  pluginSqlitePath,
  REFRESH_HOST_VERSION_ENV,
  RefreshHostVersion,
  resolveRefreshHostVersion,
  layer as refreshHostVersionLayer,
} from "../index.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";

const C0_UPSTREAM_MODIFIED_PATHS = [
  "packages/contracts/src/index.ts",
  "apps/server/src/binCli.ts",
  "packages/shared/src/semver.ts",
] as const;

const decodeManifest = Schema.decodeSync(RefreshPluginManifest);
const decodeUnknownManifest = Schema.decodeUnknownSync(RefreshPluginManifest);
const decodeUnknownSlotKind = Schema.decodeUnknownSync(PluginSlotKind);
const decodeInstallRecord = Schema.decodeSync(PluginInstallRecord);
const decodeBootReport = Schema.decodeSync(PluginBootReport);
const decodeActiveDescriptor = Schema.decodeSync(ActivePluginDescriptor);
const decodeConfigRead = Schema.decodeSync(PluginConfigReadResponse);
const decodeConfigWrite = Schema.decodeSync(PluginConfigWriteRequest);
const decodeRegistryDoc = Schema.decodeSync(PluginRegistryDocument);
const decodeBaselineFile = Schema.decodeUnknownEffect(UpstreamBaselineFile);
const decodePatchEntry = Schema.decodeUnknownEffect(PatchRegistryEntry);

const cliTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  TestConsole.layer,
);

describe("C0 plugin host contracts", () => {
  it("validates frozen shared schemas and rejects unknown slot kinds", () => {
    const validManifest = decodeManifest({
      id: "fixture.valid",
      title: "Valid Plugin",
      icon: "puzzle",
      server: "./server.mjs",
      client: "./client.mjs",
      slots: ["sidebar", "main", "config"],
      configSchema: {
        enabled: { type: "boolean", label: "Enabled", default: true },
        mode: { type: "enum", label: "Mode", options: ["a", "b"], default: "a" },
      },
    });
    expect(validManifest.slots).toEqual(["sidebar", "main", "config"]);

    expect(() => decodeUnknownSlotKind("toolbar")).toThrow();
    expect(() =>
      decodeUnknownManifest({
        id: "fixture.unknown-slot",
        title: "Unknown Slot",
        slots: ["toolbar"],
      }),
    ).toThrow();

    const record = decodeInstallRecord({
      id: "fixture.valid",
      packageName: "@refresh-fixtures/valid-plugin",
      version: "0.1.0",
      source: { kind: "local", path: "/tmp/valid", link: true },
      status: "enabled",
    });
    const report = decodeBootReport({
      active: [record],
      disabled: [],
      safeModeDisabled: [],
    });
    expect(report.active).toHaveLength(1);

    const descriptor = decodeActiveDescriptor({
      pluginId: "fixture.valid",
      title: "Valid Plugin",
      clientUrl: pluginClientRoutePath("fixture.valid", "index.js"),
      slots: ["sidebar", "main", "config"],
      status: "enabled",
    });
    expect(descriptor.clientUrl).toBe("/api/plugins/fixture.valid/client/index.js");

    expect(
      decodeConfigRead({
        pluginId: "fixture.valid",
        values: { enabled: true, retries: 3, mode: "compact" },
      }).pluginId,
    ).toBe("fixture.valid");
    expect(
      decodeConfigWrite({
        values: { enabled: false },
      }).values.enabled,
    ).toBe(false);
    expect(
      decodeRegistryDoc({
        schemaVersion: 1,
        updatedAt: "2026-12-08T00:00:00Z",
        plugins: [record],
      }).schemaVersion,
    ).toBe(1);
  });

  it("returns PluginNotImplementedError from the frozen shared semver stub", () => {
    try {
      satisfiesRefreshEngineRange("0.1.0", "^0.1.0");
      expect.unreachable("Expected satisfiesRefreshEngineRange to throw PluginNotImplementedError");
    } catch (error) {
      expect(isPluginNotImplementedError(error) ? error.operation : undefined).toBe(
        "satisfiesRefreshEngineRange",
      );
    }
  });

  it.layer(cliTestLayer)((it) => {
    it.effect("freezes hostVersion single source, state paths, and route constants", () =>
      Effect.gen(function* () {
        expect(DEFAULT_REFRESH_HOST_VERSION).toBe("0.1.0");
        expect(resolveRefreshHostVersion({ env: {} })).toBe("0.1.0");
        expect(
          resolveRefreshHostVersion({
            env: { [REFRESH_HOST_VERSION_ENV]: "0.2.0" },
          }),
        ).toBe("0.2.0");
        expect(
          resolveRefreshHostVersion({
            override: "0.3.0",
            env: { [REFRESH_HOST_VERSION_ENV]: "0.2.0" },
          }),
        ).toBe("0.3.0");

        const injected = yield* Effect.map(RefreshHostVersion, (service) => service.version).pipe(
          Effect.provide(refreshHostVersionLayer("0.2.0")),
        );
        expect(injected).toBe("0.2.0");

        const path = yield* Path.Path;
        const stateDir = "/tmp/refresh-state";
        expect(pluginRegistryPath(stateDir)).toBe(path.join(stateDir, "plugins", "registry.json"));
        expect(pluginInstallDir(stateDir)).toBe(path.join(stateDir, "plugins", "installed"));
        expect(pluginPackageDir(stateDir, "demo")).toBe(
          path.join(stateDir, "plugins", "installed", "demo"),
        );
        expect(pluginDataDir(stateDir, "demo")).toBe(path.join(stateDir, "plugins-data", "demo"));
        expect(pluginSqlitePath(stateDir, "demo")).toBe(
          path.join(stateDir, "plugins-data", "demo", "plugin.sqlite"),
        );
        expect(pluginConfigPath(stateDir, "demo")).toBe(
          path.join(stateDir, "plugins-data", "demo", "config.json"),
        );

        expect(PLUGIN_API_ROUTE_PREFIX).toBe("/api/plugins");
        expect(pluginApiRoutePath("demo", "/ping")).toBe("/api/plugins/demo/ping");
        expect(pluginClientRoutePath("demo", "/index.js")).toBe(
          "/api/plugins/demo/client/index.js",
        );
        expect(pluginConfigEndpointPath("demo")).toBe("/api/plugins/demo/config");
      }),
    );

    it.effect("exposes plugin --help with add/remove/list/enable/disable", () =>
      Effect.gen(function* () {
        const cli = makeCli({ cloudEnabled: false });
        yield* Command.runWith(cli, { version: "0.1.0" })(["plugin", "--help"]);
        const helpOutput = (yield* TestConsole.logLines).join("\n");

        for (const subcommand of ["add", "remove", "list", "enable", "disable"]) {
          expect(helpOutput).toContain(subcommand);
        }
      }),
    );

    it.effect("provides readable plugin fixtures for all contract scenarios", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        for (const fixtureDir of Object.values(PLUGIN_FIXTURES)) {
          const pkgPath = path.join(fixtureDir, "package.json");
          expect(yield* fs.exists(pkgPath)).toBe(true);
          const pkg = JSON.parse(yield* fs.readFileString(pkgPath)) as {
            name?: string;
            engines?: { refresh?: string };
            refresh?: { server?: string; client?: string };
          };
          expect(pkg.name).toBeTruthy();
          expect(pkg.engines?.refresh).toBeTruthy();
          if (pkg.refresh?.server) {
            expect(yield* fs.exists(path.join(fixtureDir, pkg.refresh.server))).toBe(true);
          }
          if (pkg.refresh?.client) {
            expect(yield* fs.exists(path.join(fixtureDir, pkg.refresh.client))).toBe(true);
          }
        }
      }),
    );

    it.effect("registers every upstream file modified in C0 with a non-empty exitCondition", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
        const baselinePath = path.join(repoRoot, "refresh", "upstream-baseline.json");
        expect(yield* fs.exists(baselinePath)).toBe(true);
        const baseline = yield* decodeBaselineFile(
          JSON.parse(yield* fs.readFileString(baselinePath)),
        );
        expect(baseline.upstreamRepo).toBe("pingdotgg/t3code");
        expect(baseline.upstreamCommit.length).toBeGreaterThanOrEqual(7);

        const patchesDir = path.join(repoRoot, baseline.patchesDir);
        const fileNames = (yield* fs.readDirectory(patchesDir)).filter((name) =>
          name.endsWith(".json"),
        );
        const patchEntries = yield* Effect.forEach(fileNames, (name) =>
          Effect.flatMap(fs.readFileString(path.join(patchesDir, name)), (raw) =>
            decodePatchEntry(JSON.parse(raw)),
          ),
        );

        for (const upstreamPath of C0_UPSTREAM_MODIFIED_PATHS) {
          const entry = patchEntries.find((patch) => patch.upstreamPath === upstreamPath);
          expect(entry, `Missing patch registry entry for ${upstreamPath}`).toBeDefined();
          expect(entry?.exitCondition.trim().length).toBeGreaterThan(0);
        }
      }),
    );
  });
});
