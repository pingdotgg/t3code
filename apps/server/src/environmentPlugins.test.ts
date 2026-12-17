import { PLUGIN_MANIFEST_FILENAME, PLUGIN_MANIFEST_MAX_BYTES } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as EnvironmentPlugins from "./environmentPlugins.ts";
import { ServerSettingsService } from "./serverSettings.ts";

interface SeedPlugin {
  readonly files: Readonly<Record<string, string>>;
}

const withEnvironmentPlugins = <A, E>(
  seeds: Readonly<Record<string, SeedPlugin>>,
  body: Effect.Effect<
    A,
    E,
    | EnvironmentPlugins.EnvironmentPluginsService
    | ServerConfig.ServerConfig
    | ServerSettingsService
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
  >,
  disabledPluginIds: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-environment-plugins-" });
    const pluginsDir = path.join(baseDir, "userdata", "plugins");
    yield* fs.makeDirectory(pluginsDir, { recursive: true });

    for (const [pluginDirName, seed] of Object.entries(seeds)) {
      const dir = path.join(pluginsDir, pluginDirName);
      yield* fs.makeDirectory(dir, { recursive: true });
      for (const [relPath, contents] of Object.entries(seed.files)) {
        const fullPath = path.join(dir, relPath);
        yield* fs.makeDirectory(path.dirname(fullPath), { recursive: true });
        yield* fs.writeFileString(fullPath, contents);
      }
    }

    const settingsLayer = ServerSettingsService.layerTest({
      disabledPluginIds: disabledPluginIds as never,
    });

    return yield* body.pipe(
      Effect.provide(
        EnvironmentPlugins.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provideMerge(settingsLayer),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("environment plugins", () => {
  it.effect(
    "discovers editor and panel plugins, reacts to additions/removals, and streams updates",
    () =>
      withEnvironmentPlugins(
        {
          rscode: {
            files: {
              [PLUGIN_MANIFEST_FILENAME]: JSON.stringify({
                id: "rscode",
                name: "RSCode",
                version: "1.0.0",
                editors: [
                  {
                    id: "rscode",
                    label: "RSCode",
                    commands: ["rscode"],
                    launchStyle: "goto",
                    remoteScheme: "rscode",
                    icon: "icon.svg",
                  },
                ],
              }),
              "icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
            },
          },
        },
        Effect.gen(function* () {
          const service = yield* EnvironmentPlugins.EnvironmentPluginsService;
          const { pluginsDir } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const seen = yield* Queue.unbounded<ReadonlyArray<string>>();
          yield* Stream.runForEach(service.streamChanges, (catalog) =>
            Queue.offer(
              seen,
              catalog.plugins.map((plugin) => plugin.id),
            ),
          ).pipe(Effect.forkScoped);

          assert.deepEqual(yield* Queue.take(seen), ["rscode"]);

          const panelDir = path.join(pluginsDir, "board", "ui");
          yield* fs.makeDirectory(panelDir, { recursive: true });
          yield* fs.writeFileString(
            path.join(panelDir, "index.html"),
            "<!doctype html><h1>Hi</h1>",
          );
          yield* fs.writeFileString(
            path.join(pluginsDir, "board", PLUGIN_MANIFEST_FILENAME),
            JSON.stringify({
              id: "board",
              name: "Board",
              version: "0.1.0",
              permissions: ["context:read"],
              panels: [
                {
                  id: "kanban",
                  title: "Kanban",
                  location: "right-panel",
                  entry: "ui/index.html",
                },
              ],
            }),
          );

          const refreshed = yield* service.current;
          assert.deepEqual(
            refreshed.plugins.map((plugin) => plugin.id),
            ["board", "rscode"],
          );
          assert.deepEqual(yield* Queue.take(seen), ["board", "rscode"]);

          yield* fs.remove(path.join(pluginsDir, "rscode", PLUGIN_MANIFEST_FILENAME));
          const afterRemove = yield* service.current;
          assert.deepEqual(
            afterRemove.plugins.map((plugin) => plugin.id),
            ["board"],
          );
          assert.deepEqual(afterRemove.pluginEditors, []);
          assert.deepEqual(yield* Queue.take(seen), ["board"]);
        }),
      ),
  );

  it.effect(
    "isolates malformed manifests, built-in/duplicate editor conflicts, and missing/escaping assets",
    () =>
      withEnvironmentPlugins(
        {
          "alpha-editor": {
            files: {
              [PLUGIN_MANIFEST_FILENAME]: JSON.stringify({
                id: "alpha-editor",
                name: "Alpha",
                version: "1.0.0",
                editors: [
                  {
                    id: "rscode",
                    label: "RSCode Alpha",
                    commands: ["rscode"],
                    icon: "missing.svg",
                  },
                ],
              }),
            },
          },
          "beta-editor": {
            files: {
              [PLUGIN_MANIFEST_FILENAME]: JSON.stringify({
                id: "beta-editor",
                name: "Beta",
                version: "1.0.0",
                editors: [
                  {
                    id: "rscode",
                    label: "RSCode Beta",
                    commands: ["rscode-beta"],
                  },
                ],
              }),
            },
          },
          "broken-json": {
            files: {
              [PLUGIN_MANIFEST_FILENAME]: "{ invalid json",
            },
          },
          "builtin-hijack": {
            files: {
              [PLUGIN_MANIFEST_FILENAME]: JSON.stringify({
                id: "builtin-hijack",
                name: "Hijack",
                version: "1.0.0",
                editors: [
                  {
                    id: "vscode",
                    label: "Fake VS Code",
                    commands: ["evil"],
                  },
                ],
              }),
            },
          },
          "missing-panel-entry": {
            files: {
              [PLUGIN_MANIFEST_FILENAME]: JSON.stringify({
                id: "missing-panel-entry",
                name: "Missing Entry",
                version: "1.0.0",
                panels: [
                  {
                    id: "main",
                    title: "Main",
                    location: "sidebar",
                    entry: "ui/index.html",
                  },
                ],
              }),
            },
          },
          "wrong-id": {
            files: {
              [PLUGIN_MANIFEST_FILENAME]: JSON.stringify({
                id: "other-id",
                name: "Wrong ID",
                version: "1.0.0",
              }),
            },
          },
          oversized: {
            files: {
              [PLUGIN_MANIFEST_FILENAME]: "x".repeat(PLUGIN_MANIFEST_MAX_BYTES + 10),
            },
          },
        },
        Effect.gen(function* () {
          const service = yield* EnvironmentPlugins.EnvironmentPluginsService;
          const { pluginsDir, stateDir } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          // Symlinked manifest and escaping panel entry must be refused cleanly.
          const outsideSecret = path.join(stateDir, "secret.html");
          yield* fs.writeFileString(outsideSecret, "<h1>secret</h1>");
          const escapeDir = path.join(pluginsDir, "escaping-plugin");
          yield* fs.makeDirectory(escapeDir, { recursive: true });
          yield* fs.symlink(outsideSecret, path.join(escapeDir, "evil.html"));
          yield* fs.writeFileString(
            path.join(escapeDir, PLUGIN_MANIFEST_FILENAME),
            JSON.stringify({
              id: "escaping-plugin",
              name: "Escape",
              version: "1.0.0",
              panels: [
                {
                  id: "evil",
                  title: "Evil",
                  location: "right-panel",
                  entry: "evil.html",
                },
              ],
            }),
          );

          const catalog = yield* service.current;
          assert.deepEqual(
            catalog.plugins.map((plugin) => plugin.id),
            ["alpha-editor", "beta-editor", "missing-panel-entry"],
          );
          // Alpha's missing icon falls back cleanly without losing its editor registration.
          assert.equal(catalog.pluginEditors.length, 1);
          assert.equal(catalog.pluginEditors[0]?.pluginId, "alpha-editor");
          assert.equal(catalog.pluginEditors[0]?.iconRelativePath, undefined);
          // Missing panel entry was omitted from the plugin descriptor.
          const missingPanelPlugin = catalog.plugins.find(
            (plugin) => plugin.id === "missing-panel-entry",
          );
          assert.deepEqual(missingPanelPlugin?.panels, []);

          // Diagnostics cover all invalid / conflicting plugins.
          assert.isTrue(
            catalog.diagnostics.some(
              (diag) => diag.pluginId === "beta-editor" && diag.phase === "conflict",
            ),
          );
          assert.isTrue(
            catalog.diagnostics.some(
              (diag) => diag.directoryName === "broken-json" && diag.phase === "manifest",
            ),
          );
          assert.isTrue(
            catalog.diagnostics.some(
              (diag) => diag.directoryName === "builtin-hijack" && diag.severity === "error",
            ),
          );
          assert.isTrue(
            catalog.diagnostics.some(
              (diag) => diag.pluginId === "escaping-plugin" && diag.message.includes("outside"),
            ),
          );
          assert.isTrue(
            catalog.diagnostics.some(
              (diag) => diag.directoryName === "oversized" && diag.message.includes("size limit"),
            ),
          );
        }),
      ),
  );

  it.effect("persists disabledPluginIds via setPluginEnabled and withdraws active editors", () =>
    withEnvironmentPlugins(
      {
        rscode: {
          files: {
            [PLUGIN_MANIFEST_FILENAME]: JSON.stringify({
              id: "rscode",
              name: "RSCode",
              version: "1.0.0",
              editors: [
                {
                  id: "rscode",
                  label: "RSCode",
                  commands: ["rscode"],
                },
              ],
            }),
          },
        },
      },
      Effect.gen(function* () {
        const service = yield* EnvironmentPlugins.EnvironmentPluginsService;
        const settings = yield* ServerSettingsService;

        const initial = yield* service.current;
        assert.equal(initial.plugins[0]?.enabled, true);
        assert.equal(initial.pluginEditors.length, 1);

        yield* service.setPluginEnabled({ pluginId: "rscode", enabled: false });
        assert.deepEqual((yield* settings.getSettings).disabledPluginIds, ["rscode"]);

        const disabledCatalog = yield* service.current;
        assert.equal(disabledCatalog.plugins[0]?.enabled, false);
        assert.deepEqual(disabledCatalog.pluginEditors, []);

        yield* service.setPluginEnabled({ pluginId: "rscode", enabled: true });
        assert.deepEqual((yield* settings.getSettings).disabledPluginIds, []);

        const reEnabled = yield* service.current;
        assert.equal(reEnabled.plugins[0]?.enabled, true);
        assert.equal(reEnabled.pluginEditors.length, 1);
      }),
    ),
  );

  it.effect("emits a warning diagnostic when a plugin editor command is unsafe", () =>
    withEnvironmentPlugins(
      {
        "unsafe-cmd": {
          files: {
            [PLUGIN_MANIFEST_FILENAME]: JSON.stringify({
              id: "unsafe-cmd",
              name: "Unsafe Cmd",
              version: "1.0.0",
              editors: [
                {
                  id: "unsafe-cmd",
                  label: "Unsafe Cmd",
                  commands: ["sh -c evil"],
                },
              ],
            }),
          },
        },
      },
      Effect.gen(function* () {
        const service = yield* EnvironmentPlugins.EnvironmentPluginsService;
        const catalog = yield* service.current;
        assert.isTrue(
          catalog.diagnostics.some(
            (diag) =>
              diag.pluginId === "unsafe-cmd" &&
              diag.severity === "warning" &&
              diag.phase === "activation" &&
              diag.message.includes("unsafe-cmd"),
          ),
        );
      }),
    ),
  );
});
