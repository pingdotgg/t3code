// @effect-diagnostics nodeBuiltinImport:off -- Drive real CLI and server processes in an isolated home.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  type PluginRegistryDocument,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";

import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { pluginDataDir, pluginPackageDir, pluginRegistryPath } from "../paths.ts";

const bin = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));
const token = "refresh-plugin-enablement-test-token";
const id = "fixture.valid";
const route = "/api/plugins/fixture.valid/ping";
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const serverSource = `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
let activations = 0;
export function activate(ctx) {
  const activation = ++activations;
  ctx.onDispose(() => appendFileSync(join(ctx.dataDir, "disposed"), activation + "\\n"));
  ctx.registerHttpRoute("/ping", () => Response.json({ pid: process.pid, activation }));
}
`;

async function openPort() {
  const server = NodeNet.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === "string") throw new Error("Expected a TCP test port.");
  return address.port;
}

async function withInstallation<T>(
  version: string,
  check: (fixture: Awaited<ReturnType<typeof prepareInstallation>>) => Promise<T>,
) {
  const home = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "refresh-enablement-")),
  );
  try {
    return await check(await prepareInstallation(home, version));
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
}

async function prepareInstallation(home: string, version: string) {
  const baseDir = NodePath.join(home, "refresh");
  const stateDir = NodePath.join(baseDir, "userdata");
  const installed = pluginPackageDir(stateDir, id);
  await NodeFSP.mkdir(installed, { recursive: true });
  await NodeFSP.cp(PLUGIN_FIXTURES.valid, installed, { recursive: true });
  const packageJson = NodePath.join(installed, "package.json");
  const entry = NodePath.join(installed, "server.mjs");
  const pkg = JSON.parse(await NodeFSP.readFile(packageJson, "utf8"));
  await NodeFSP.writeFile(entry, serverSource);
  const registry = pluginRegistryPath(stateDir);
  await NodeFSP.writeFile(
    registry,
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-12-08T00:00:00Z",
      plugins: [
        {
          id,
          packageName: pkg.name,
          version: pkg.version,
          source: { kind: "local", path: PLUGIN_FIXTURES.valid, link: false },
          status: "enabled",
        },
      ],
    } satisfies PluginRegistryDocument),
  );
  const env = {
    PATH: NodePath.dirname(process.execPath),
    HOME: home,
    USERPROFILE: home,
    T3CODE_DEV_AUTH_TOKEN: token,
    REFRESH_HOST_VERSION: version,
  };
  return {
    baseDir,
    home,
    env,
    disposed: NodePath.join(pluginDataDir(stateDir, id), "disposed"),
    getRecord: async () =>
      (JSON.parse(await NodeFSP.readFile(registry, "utf8")) as PluginRegistryDocument).plugins[0],
    toggle: (action: "enable" | "disable") =>
      execFile(process.execPath, [bin, "plugin", action, id, "--base-dir", baseDir], {
        cwd: home,
        env,
        timeout: 40_000,
      }).catch((error: { readonly stdout: string; readonly stderr: string }) => {
        throw new Error(`${error.stderr}\n${error.stdout}`, { cause: error });
      }),
    changeEngine: (range: string) =>
      NodeFSP.writeFile(
        packageJson,
        JSON.stringify({
          ...pkg,
          engines: { ...pkg.engines, refresh: range },
        }),
      ),
    writeServer: (source: string) => NodeFSP.writeFile(entry, source),
  };
}

async function withRunningHost<T>(
  version: string,
  check: (
    fixture: Awaited<ReturnType<typeof prepareInstallation>>,
    host: {
      readonly pid: number | undefined;
      readonly get: (pathname: string) => Promise<Response>;
    },
  ) => Promise<T>,
) {
  return await withInstallation(version, async (fixture) => {
    const { home, baseDir, env } = fixture;
    const port = await openPort();
    const origin = `http://127.0.0.1:${port}`;
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        bin,
        "serve",
        "--base-dir",
        baseDir,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--dev-url",
        "http://127.0.0.1:9",
      ],
      { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const lines = NodeReadline.createInterface({ input: child.stdout });
    const ready = Promise.withResolvers<void>();
    lines.on("line", (line) => {
      if (line.startsWith("Connection string: ")) ready.resolve();
    });
    const startup = AbortSignal.timeout(15_000);
    try {
      await Promise.race([
        ready.promise,
        exited.then((code) => {
          throw new Error(`Refresh exited (${code})\n${stderr}`);
        }),
        new Promise<never>((_, reject) =>
          startup.addEventListener(
            "abort",
            () => reject(new Error(`Refresh startup timed out.\n${stderr}`)),
            { once: true },
          ),
        ),
      ]);
      return await check(fixture, {
        pid: child.pid,
        get: (pathname) =>
          Effect.runPromise(
            HttpClient.get(new URL(pathname, origin), {
              headers: {
                authorization: `Bearer ${token}`,
                [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
              },
            }).pipe(
              Effect.map((response) => Option.getOrThrow(HttpClientResponse.toWeb(response))),
              Effect.timeout("5 seconds"),
              Effect.provide(FetchHttpClient.layer),
            ),
          ),
      });
    } finally {
      lines.close();
      child.kill();
      await exited;
    }
  });
}

export const verifyDisableAndEnable = () =>
  withRunningHost("0.1.0", async (fixture, { get, pid }) => {
    expect(await (await get(route)).json()).toEqual({ pid, activation: 1 });
    expect((await fixture.toggle("disable")).stdout).toContain("fixture.valid: disabled");
    expect(await fixture.getRecord()).toMatchObject({ id, status: "disabled" });
    expect(await NodeFSP.readFile(fixture.disposed, "utf8")).toBe("1\n");
    expect((await get(route)).status).toBe(404);
    expect((await get("/api/plugins/fixture.valid/client/client.mjs")).status).toBe(404);

    await fixture.changeEngine("^9.0.0");
    await expect(fixture.toggle("enable")).rejects.toThrow("plugin requires ^9.0.0");
    expect(await fixture.getRecord()).toMatchObject({ id, status: "disabled" });
    expect((await get(route)).status).toBe(404);

    await fixture.changeEngine("^0.1.0");
    expect((await fixture.toggle("enable")).stdout).toContain("fixture.valid: enabled");
    expect(await fixture.getRecord()).toMatchObject({ id, status: "enabled" });
    expect(await (await get(route)).json()).toEqual({ pid, activation: 2 });
    expect((await get("/api/plugins/fixture.valid/client/client.mjs")).status).toBe(200);
    await fixture.toggle("enable");
    expect(await (await get(route)).json()).toEqual({ pid, activation: 2 });
    expect(await NodeFSP.readFile(fixture.disposed, "utf8")).toBe("1\n");
  });

export const verifySafeModeRecovery = () =>
  withRunningHost("0.2.0", async (fixture, { get, pid }) => {
    const before = await fixture.getRecord();
    expect(before).toMatchObject({
      id,
      status: "safe_disabled",
      lastError: expect.stringContaining("plugin requires ^0.1.0"),
    });
    await expect(fixture.toggle("enable")).rejects.toThrow("plugin requires ^0.1.0");
    expect(await fixture.getRecord()).toEqual(before);
    expect((await get(route)).status).toBe(404);

    await fixture.changeEngine("^0.2.0");
    await fixture.writeServer(`export function activate(ctx) {
      ctx.registerHttpRoute("/ping", () => Response.json({ leaked: true }));
      throw new Error("Repaired package still crashes");
    }`);
    await expect(fixture.toggle("enable")).rejects.toThrow("Repaired package still crashes");
    expect(await fixture.getRecord()).toEqual(before);
    expect((await get(route)).status).toBe(404);

    await fixture.writeServer(serverSource);
    expect((await fixture.toggle("enable")).stdout).toContain("fixture.valid: enabled");
    const updated = await fixture.getRecord();
    expect(updated).toMatchObject({ id, status: "enabled" });
    expect(updated?.lastError).toBeUndefined();
    expect(await (await get(route)).json()).toEqual({ pid, activation: 1 });
  });

export const verifyOfflineEnablement = () =>
  withInstallation("0.1.0", async (fixture) => {
    await fixture.toggle("disable");
    expect(await fixture.getRecord()).toMatchObject({ id, status: "disabled" });
    await fixture.toggle("enable");
    expect(await fixture.getRecord()).toMatchObject({ id, status: "enabled" });
    expect(await NodeFSP.readFile(fixture.disposed, "utf8")).toBe("1\n");
  });
