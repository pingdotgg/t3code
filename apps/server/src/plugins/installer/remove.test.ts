// @effect-diagnostics nodeBuiltinImport:off -- Exercise the real CLI, filesystem, and plugin SQLite data.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import { holdServerOwnershipLock } from "../../serverOwnership.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import * as PluginHost from "../host/PluginHost.ts";
import * as HostVersion from "../hostVersion.ts";
import {
  PLUGIN_LOCKFILE_NAME,
  pluginDataDir,
  pluginInstallDir,
  pluginLockfileSnapshotPath,
  pluginPackageDir,
  pluginSqlitePath,
} from "../paths.ts";
import { readInstalledRecords, withPluginCli } from "./installer.testkit.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const bin = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));

const fixtures = [
  { id: "fixture.remove-enabled", status: "enabled" },
  { id: "fixture.remove-disabled", status: "disabled" },
  { id: "fixture.remove-safe-disabled", status: "safe_disabled" },
] as const;

describe("Refresh plugin removal", () => {
  effectIt.live("S6: removes packages for all three statuses and preserves SQLite bytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-plugin-remove-" });
      const baseDir = NodePath.join(home, ".refresh");
      const stateDir = NodePath.join(baseDir, "userdata");
      const disposed = NodePath.join(home, "disposed");
      const cli = async (...args: string[]) =>
        (
          await execFile(process.execPath, [bin, "plugin", ...args], {
            cwd: home,
            env: {
              PATH: process.env.PATH,
              HOME: home,
              USERPROFILE: home,
              REFRESH_HOST_VERSION: "0.1.0",
            },
          })
        ).stdout;

      yield* Effect.promise(async () => {
        for (const { id, status } of fixtures) {
          const source = NodePath.join(home, id);
          await NodeFSP.cp(PLUGIN_FIXTURES.valid, source, { recursive: true });
          const manifest = NodePath.join(source, "package.json");
          const pkg = JSON.parse(await NodeFSP.readFile(manifest, "utf8"));
          pkg.refresh.id = id;
          await NodeFSP.writeFile(manifest, JSON.stringify(pkg));
          await NodeFSP.writeFile(
            NodePath.join(source, "server.mjs"),
            status === "safe_disabled"
              ? 'export function activate() { throw new Error("S6 activation failed"); }'
              : `
import { appendFileSync } from "node:fs";
export function activate(ctx) {
  ctx.onDispose(() => appendFileSync(${JSON.stringify(disposed)}, ctx.pluginId + "\\n"));
  ctx.registerHttpRoute("/ping", () => new Response("ok"));
}
`,
          );
          await cli("add", source);
          const installed = pluginPackageDir(stateDir, id);
          expect(
            await NodeFSP.readFile(NodePath.join(installed, PLUGIN_LOCKFILE_NAME)),
          ).not.toHaveLength(0);
        }
      });

      const runtime = PluginHost.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
        Layer.provideMerge(HostVersion.layer("0.1.0")),
      );
      yield* Effect.gen(function* () {
        const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
        yield* holdServerOwnershipLock(serverRuntimeStatePath);
        const host = yield* PluginHost.PluginHost;
        yield* host.boot;
        yield* Effect.promise(() => cli("disable", "fixture.remove-disabled"));
        expect(yield* host.findRoute("fixture.remove-enabled", "ping")).toBeDefined();

        yield* Effect.promise(async () => {
          const before = await readInstalledRecords(stateDir);
          expect(before.map(({ id, status }) => ({ id, status }))).toEqual(fixtures);
          const data = await Promise.all(
            fixtures.map(async ({ id }) => {
              const directory = pluginDataDir(stateDir, id);
              const file = pluginSqlitePath(stateDir, id);
              const snapshot = pluginLockfileSnapshotPath(stateDir, id);
              {
                using db = new NodeSqlite.DatabaseSync(file);
                db.exec("CREATE TABLE entries (value TEXT NOT NULL)");
                db.prepare("INSERT INTO entries VALUES (?)").run(id);
              }
              const note = NodePath.join(directory, "note");
              await NodeFSP.writeFile(note, Buffer.from([0x00, 0xff, 0x7f]));
              return {
                id,
                directory,
                file,
                snapshot,
                lockfile: await NodeFSP.readFile(snapshot),
                sqliteBytes: await NodeFSP.readFile(file),
                note,
                noteBytes: await NodeFSP.readFile(note),
              };
            }),
          );

          for (const { id, directory } of data) {
            await expect(cli("remove", id)).resolves.toContain(directory);
            expect((await readInstalledRecords(stateDir)).map((record) => record.id)).not.toContain(
              id,
            );
            await expect(NodeFSP.lstat(pluginPackageDir(stateDir, id))).rejects.toMatchObject({
              code: "ENOENT",
            });
            if (id === "fixture.remove-enabled") {
              expect(await NodeFSP.readFile(disposed, "utf8")).toBe(
                "fixture.remove-disabled\nfixture.remove-enabled\n",
              );
            }
          }

          expect(await cli("list")).toBe("No plugins installed.\n");
          expect(await NodeFSP.readdir(pluginInstallDir(stateDir))).toEqual([]);
          const baseEntries = await NodeFSP.readdir(baseDir);
          expect(baseEntries).not.toContain(".userdata-plugin-install.lock");
          expect(baseEntries.some((entry) => entry.startsWith(".plugin-remove-"))).toBe(false);
          for (const {
            id,
            directory,
            file,
            sqliteBytes,
            note,
            noteBytes,
            snapshot,
            lockfile,
          } of data) {
            expect((await NodeFSP.readdir(directory)).sort()).toEqual([
              "note",
              "plugin.sqlite",
              PLUGIN_LOCKFILE_NAME,
            ]);
            expect(await NodeFSP.readFile(snapshot)).toEqual(lockfile);
            expect(await NodeFSP.readFile(file)).toEqual(sqliteBytes);
            expect(await NodeFSP.readFile(note)).toEqual(noteBytes);
            using db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
            expect(db.prepare("SELECT value FROM entries").get()).toEqual({ value: id });
          }
        });

        expect(yield* host.findRoute("fixture.remove-enabled", "ping")).toBeUndefined();
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("reports an uninstalled ID as a CLI error", () =>
    withPluginCli(async ({ cli }) => {
      await expect(cli("remove", "fixture.missing")).rejects.toMatchObject({
        stderr: expect.stringContaining('Plugin "fixture.missing" is not installed.'),
      });
    }));
});
