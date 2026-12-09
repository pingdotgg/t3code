// @effect-diagnostics nodeBuiltinImport:off -- Kill real CLI processes and race them against the in-process host.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";

import * as ServerConfig from "../../config.ts";
import { holdServerOwnershipLock } from "../../serverOwnership.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import * as PluginHost from "../host/PluginHost.ts";
import * as HostVersion from "../hostVersion.ts";
import { pluginInstallDir } from "../paths.ts";
import * as PluginTextGeneration from "../textGeneration/PluginTextGeneration.ts";
import { readInstalledRecords, withPluginCli } from "./installer.testkit.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const bin = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));
const PATH = process.env.PATH;

const copyFixture = async (home: string, id: string) => {
  const source = NodePath.join(home, id);
  await NodeFSP.cp(PLUGIN_FIXTURES.valid, source, { recursive: true });
  const manifest = NodePath.join(source, "package.json");
  const pkg = JSON.parse(await NodeFSP.readFile(manifest, "utf8"));
  pkg.refresh.id = id;
  await NodeFSP.writeFile(manifest, JSON.stringify(pkg));
  return { source, manifest, pkg };
};

/** A socket the plugin code connects to, so the test acts exactly while that code is running. */
const listenForPlugin = async (socketPath: string) => {
  const server = NodeNet.createServer();
  const connected = new Promise<NodeNet.Socket>((resolve) => server.once("connection", resolve));
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { connected, close: () => server.close() };
};

describe("Refresh plugin state lock", () => {
  it("does not block the next install after an install is killed while holding the lock", () =>
    withPluginCli(async ({ cli, spawnCli, home, stateDir }) => {
      const socketPath = NodePath.join(home, "s");
      const { source, manifest, pkg } = await copyFixture(home, "fixture.killed");
      await NodeFSP.writeFile(
        NodePath.join(source, "hold.cjs"),
        `require("node:net").connect(${JSON.stringify(socketPath)}).on("close", () => process.exit(0));\n`,
      );
      await NodeFSP.writeFile(
        manifest,
        JSON.stringify({ ...pkg, scripts: { postinstall: "node hold.cjs" } }),
      );
      const listener = await listenForPlugin(socketPath);

      const killed = spawnCli("add", source);
      const exited = new Promise((resolve) => killed.once("exit", resolve));
      const postinstall = await listener.connected;
      await expect(cli("add", PLUGIN_FIXTURES.valid, "--link")).rejects.toMatchObject({
        stderr: expect.stringContaining("Another Refresh plugin install or removal is in progress"),
      });
      killed.kill("SIGKILL");
      await exited;
      postinstall.destroy();
      listener.close();

      await NodeFSP.writeFile(manifest, JSON.stringify(pkg));
      await expect(cli("add", source)).resolves.toContain("fixture.killed 0.1.0 (enabled)");
      await expect(cli("list")).resolves.toBe("fixture.killed\t0.1.0\tenabled\n");
      expect(await NodeFSP.readdir(pluginInstallDir(stateDir))).toEqual(["fixture.killed"]);
    }));

  effectIt.live("keeps a CLI install that lands while the server is enabling another plugin", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "refresh-plugin-race-" });
      const baseDir = NodePath.join(home, ".refresh");
      const stateDir = NodePath.join(baseDir, "userdata");
      const socketPath = NodePath.join(home, "s");
      const cli = (...args: string[]) =>
        Effect.promise(() =>
          execFile(process.execPath, [bin, "plugin", ...args], {
            cwd: home,
            env: { PATH, HOME: home, USERPROFILE: home, REFRESH_HOST_VERSION: "0.1.0" },
          }),
        );

      const slow = yield* Effect.promise(() => copyFixture(home, "fixture.slow"));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(slow.source, "server.mjs"),
          `
import { connect } from "node:net";
export function activate() {
  return new Promise((resolve) => connect(${JSON.stringify(socketPath)}).once("data", resolve));
}
`,
        ),
      );
      const other = yield* Effect.promise(() => copyFixture(home, "fixture.other"));
      yield* cli("add", slow.source, "--link");
      yield* cli("disable", "fixture.slow");
      const listener = yield* Effect.promise(() => listenForPlugin(socketPath));

      const runtime = PluginHost.layer.pipe(
        Layer.provide(PluginTextGeneration.layerOffline),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
        Layer.provideMerge(HostVersion.layer("0.1.0")),
      );
      yield* Effect.gen(function* () {
        const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
        yield* holdServerOwnershipLock(serverRuntimeStatePath);
        const host = yield* PluginHost.PluginHost;
        yield* host.boot;
        const enabling = yield* Effect.forkScoped(host.setEnabled("fixture.slow", true));
        const activation = yield* Effect.promise(() => listener.connected);
        yield* cli("add", other.source, "--link");
        activation.end("go");
        yield* Fiber.join(enabling);
        listener.close();
      }).pipe(Effect.provide(runtime));

      const records = yield* Effect.promise(() => readInstalledRecords(stateDir));
      expect(records.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: "fixture.slow", status: "enabled" },
        { id: "fixture.other", status: "enabled" },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
