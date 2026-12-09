// @effect-diagnostics nodeBuiltinImport:off -- Exercise the CLI with an isolated process and home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import type { PluginRegistryDocument } from "@t3tools/contracts";
import { expect } from "vite-plus/test";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { pluginDataDir, pluginInstallDir, pluginPackageDir, pluginRegistryPath } from "../paths.ts";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const bin = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));

export async function withPluginCli(
  check: (fixture: {
    readonly stateDir: string;
    readonly home: string;
    readonly cliWithRegistry: (registry: string, ...args: string[]) => Promise<string>;
    readonly cli: (...args: string[]) => Promise<string>;
    readonly cliAtVersion: (version: string, ...args: string[]) => Promise<string>;
    readonly spawnCli: (...args: string[]) => NodeChildProcess.ChildProcess;
  }) => Promise<void>,
) {
  await using home = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "refresh-plugin-cli-"),
  );
  const stateDir = NodePath.join(home.path, ".refresh", "userdata");
  const options = (version: string, registry: string) => ({
    cwd: home.path,
    env: {
      PATH: process.env.PATH,
      HOME: home.path,
      USERPROFILE: home.path,
      REFRESH_HOST_VERSION: version,
      npm_config_registry: registry,
      npm_config_fetch_retries: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  const cliWith = async (version: string, registry: string, args: string[]) => {
    const { stdout } = await run(
      process.execPath,
      [bin, "plugin", ...args],
      options(version, registry),
    );
    return stdout;
  };
  await check({
    stateDir,
    home: home.path,
    cliWithRegistry: (registry, ...args) => cliWith("0.1.0", registry, args),
    cli: (...args) => cliWith("0.1.0", "http://127.0.0.1:9", args),
    cliAtVersion: (version, ...args) => cliWith(version, "http://127.0.0.1:9", args),
    spawnCli: (...args) =>
      NodeChildProcess.spawn(
        process.execPath,
        [bin, "plugin", ...args],
        options("0.1.0", "http://127.0.0.1:9"),
      ),
  });
}

export const verifyLinkedInstall = () =>
  withPluginCli(async ({ stateDir, cli }) => {
    await expect(cli("add", PLUGIN_FIXTURES.valid, "--link")).resolves.toContain(
      "fixture.valid 0.1.0 (enabled)",
    );
    const directory = pluginPackageDir(stateDir, "fixture.valid");
    expect(await NodeFSP.readlink(directory)).toBe(await NodeFSP.realpath(PLUGIN_FIXTURES.valid));
    expect((await NodeFSP.stat(pluginDataDir(stateDir, "fixture.valid"))).isDirectory()).toBe(true);
    await expect(cli("list")).resolves.toContain("fixture.valid\t0.1.0\tenabled");
  });

async function snapshotDirectory(directory: string): Promise<unknown> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  return await Promise.all(
    entries.map(async (entry) => {
      const file = NodePath.join(directory, entry.name);
      const contents = entry.isDirectory()
        ? await snapshotDirectory(file)
        : entry.isSymbolicLink()
          ? await NodeFSP.readlink(file)
          : await NodeFSP.readFile(file);
      return { name: entry.name, contents };
    }),
  );
}

export const verifyRejectedInstalls = () =>
  withPluginCli(async ({ stateDir, cli }) => {
    await cli("add", PLUGIN_FIXTURES.valid);
    const registryPath = pluginRegistryPath(stateDir);
    const installed = pluginInstallDir(stateDir);
    const lockfile = NodePath.join(installed, "fixture.valid", "pnpm-lock.yaml");
    const before = {
      registry: await NodeFSP.readFile(registryPath),
      lockfile: await NodeFSP.readFile(lockfile),
      installed: await snapshotDirectory(installed),
    };
    const rejected = [
      [PLUGIN_FIXTURES.incompatible, /plugin requires \^9\.0\.0/],
      [PLUGIN_FIXTURES.installFail, /pnpm install exited with code 1/],
    ] as const;
    for (const [fixture, reason] of rejected) {
      await expect(cli("add", fixture)).rejects.toMatchObject({
        stderr: expect.stringMatching(reason),
      });
      expect(await NodeFSP.readFile(registryPath)).toEqual(before.registry);
      expect(await NodeFSP.readFile(lockfile)).toEqual(before.lockfile);
      expect(await snapshotDirectory(installed)).toEqual(before.installed);
    }
    await expect(cli("list")).resolves.toBe("fixture.valid\t0.1.0\tenabled\n");
  });

export const verifyPackageSources = () =>
  withPluginCli(async ({ cli, cliWithRegistry, home, stateDir }) => {
    const tarball = NodePath.join(home, "valid.tgz");
    const repo = NodePath.join(home, "local-plugin-repo");
    await NodeFSP.cp(PLUGIN_FIXTURES.valid, repo, { recursive: true });
    await run("git", ["-C", repo, "init", "--quiet"], {
      env: { PATH: process.env.PATH, HOME: home },
    });
    await run("git", ["-C", repo, "add", "."], { env: { PATH: process.env.PATH, HOME: home } });
    await run(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=Refresh",
        "-c",
        "user.email=refresh@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "Fixture",
      ],
      { env: { PATH: process.env.PATH, HOME: home } },
    );
    const pack = async (directory: string, destination: string) => {
      const { stdout } = await run("npm", ["pack", "--json", "--ignore-scripts", directory], {
        cwd: home,
        env: { PATH: process.env.PATH, HOME: home, npm_config_registry: "http://127.0.0.1:9" },
      });
      await NodeFSP.rename(NodePath.join(home, JSON.parse(stdout)[0].filename), destination);
    };
    await pack(repo, tarball);
    const failed = NodePath.join(home, "failed.tgz");
    await pack(PLUGIN_FIXTURES.installFail, failed);

    const name = "@refresh-fixtures/valid-plugin";
    const archive = await NodeFSP.readFile(tarball);
    const registry = NodeHttp.createServer((request, response) => {
      if (request.url === "/valid.tgz") {
        response.end(archive);
        return;
      }
      if (decodeURIComponent(request.url ?? "") !== `/${name}`) {
        response.writeHead(404).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          name,
          "dist-tags": { latest: "0.1.0" },
          versions: {
            "0.1.0": {
              name,
              version: "0.1.0",
              dist: {
                tarball: `http://${request.headers.host}/valid.tgz`,
              },
            },
          },
        }),
      );
    });
    await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
    try {
      const address = registry.address();
      if (address === null || typeof address === "string")
        throw new Error("Expected a TCP registry.");
      const gitSpec = `git+${NodeURL.pathToFileURL(repo).href}`;
      for (const [spec, source] of [
        [tarball, { kind: "tarball", pathOrUrl: tarball }],
        [gitSpec, { kind: "github", repoSpec: gitSpec }],
        [`${name}@0.1.0`, { kind: "npm", spec: `${name}@0.1.0` }],
      ] as const) {
        await expect(
          cliWithRegistry(`http://127.0.0.1:${address.port}`, "add", spec),
        ).resolves.toContain("fixture.valid 0.1.0 (enabled)");
        await expect(readInstalledRecords(stateDir)).resolves.toEqual([
          expect.objectContaining({ id: "fixture.valid", version: "0.1.0", source }),
        ]);
      }
      const registryPath = pluginRegistryPath(stateDir);
      const before = await NodeFSP.readFile(registryPath);
      const installed = await snapshotDirectory(pluginInstallDir(stateDir));
      await expect(cli("add", failed)).rejects.toMatchObject({
        stderr: expect.stringContaining("pnpm install exited with code 1"),
      });
      await expect(NodeFSP.readFile(registryPath)).resolves.toEqual(before);
      await expect(snapshotDirectory(pluginInstallDir(stateDir))).resolves.toEqual(installed);
    } finally {
      await new Promise<void>((resolve, reject) =>
        registry.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

export const readInstalledRecords = async (stateDir: string) => {
  const text = await NodeFSP.readFile(pluginRegistryPath(stateDir), "utf8");
  const registry: PluginRegistryDocument = JSON.parse(text);
  return registry.plugins;
};
