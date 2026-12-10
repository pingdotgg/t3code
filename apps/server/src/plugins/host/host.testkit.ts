// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Start an isolated server and exercise its HTTP endpoints.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  pluginHostActionPath,
  ProviderInstanceId,
  type ActivePluginsResponse,
  type PluginConfigValues,
  type PluginInstallRecord,
  type PluginRegistryDocument,
  type RefreshPluginManifest,
  type ServerSettings,
} from "@t3tools/contracts";
import { responsePayloads } from "@t3tools/shared/mcpResponsePayloads";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { chromium } from "playwright-core";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import {
  pluginConfigPath,
  pluginPackageDir,
  pluginRegistryPath,
  pluginsRootDir,
} from "../paths.ts";

const testToken = "refresh-plugin-host-test-session-token";
const bin = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));
const run = NodeUtil.promisify(NodeChildProcess.execFile);

type Fixture = {
  readonly directory: string;
  readonly id: string;
  readonly activateSource?: string;
  readonly inspectContext?: boolean;
  readonly status?: PluginInstallRecord["status"];
  readonly installWithRisk?: true;
  readonly manifest?: Partial<RefreshPluginManifest>;
  readonly config?: PluginConfigValues;
  readonly scenario?: unknown;
};

const valid = { directory: PLUGIN_FIXTURES.valid, id: "fixture.valid" };

async function localPort() {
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

export async function withHost(
  version: string,
  fixtures: ReadonlyArray<Fixture>,
  check: (host: {
    readonly stateDir: string;
    readonly get: (path: string, authenticated?: boolean) => Promise<Response>;
    readonly post: (path: string, body?: unknown) => Promise<Response>;
    readonly origin: string;
    readonly restart: () => Promise<void>;
    readonly cli: (...args: string[]) => Promise<string>;
    readonly home: string;
    readonly logs: () => string;
    readonly outsideMcpAuthorization: () => Promise<string>;
  }) => Promise<void>,
  {
    browserOrigin,
    settings,
    replayAgent,
    captureReplayMcp,
  }: {
    browserOrigin?: string;
    settings?: Partial<ServerSettings>;
    replayAgent?: URL;
    captureReplayMcp?: true;
  } = {},
) {
  const home = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "refresh-plugin-host-")),
  );
  const baseDir = NodePath.join(home, "state");
  const stateDir = NodePath.join(baseDir, "userdata");
  try {
    await NodeFSP.mkdir(pluginsRootDir(stateDir), { recursive: true });
    const plugins = await Promise.all(
      fixtures
        .filter((fixture) => !fixture.installWithRisk)
        .map(async (fixture) => {
          const directory = pluginPackageDir(stateDir, fixture.id);
          await NodeFSP.cp(fixture.directory, directory, { recursive: true });
          const packageJson = JSON.parse(
            await NodeFSP.readFile(NodePath.join(directory, "package.json"), "utf8"),
          );
          packageJson.refresh = { ...packageJson.refresh, ...fixture.manifest, id: fixture.id };
          await NodeFSP.writeFile(
            NodePath.join(directory, "package.json"),
            JSON.stringify(packageJson),
          );
          if (fixture.config !== undefined) {
            const configPath = pluginConfigPath(stateDir, fixture.id);
            await NodeFSP.mkdir(NodePath.dirname(configPath), { recursive: true });
            await NodeFSP.writeFile(configPath, JSON.stringify(fixture.config));
          }
          if (fixture.scenario !== undefined) {
            await NodeFSP.writeFile(
              NodePath.join(directory, "scenario.json"),
              JSON.stringify(fixture.scenario),
            );
          }
          if (fixture.activateSource !== undefined) {
            await NodeFSP.writeFile(NodePath.join(directory, "server.mjs"), fixture.activateSource);
          } else if (fixture.inspectContext) {
            const file = NodePath.join(directory, "server.mjs");
            const original = await NodeFSP.readFile(file, "utf8");
            await NodeFSP.writeFile(
              file,
              original.replace(
                "export function activate(ctx) {",
                `export function activate(ctx) {
            ctx.registerHttpRoute("/context", () => Response.json(Object.keys(ctx).sort()));
            ctx.registerHttpRoute("/client/client.mjs", () => Response.json({ pluginRoute: true }));
            ctx.registerHttpRoute("/client/missing.mjs", () => Response.json({ pluginRoute: true }));
          `,
              ),
            );
          }
          return {
            id: fixture.id,
            packageName: packageJson.name,
            version: packageJson.version,
            source: { kind: "local", path: fixture.directory, link: false },
            status: fixture.status ?? "enabled",
          } satisfies PluginInstallRecord;
        }),
    );
    await NodeFSP.writeFile(
      pluginRegistryPath(stateDir),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-08T00:00:00Z",
        plugins,
      } satisfies PluginRegistryDocument),
    );

    for (const fixture of fixtures.filter((entry) => entry.installWithRisk)) {
      const install = (...flags: string[]) =>
        run(
          process.execPath,
          [bin, "plugin", "add", fixture.directory, "--link", "--base-dir", baseDir, ...flags],
          {
            cwd: home,
            env: { PATH: process.env.PATH, HOME: home, REFRESH_HOST_VERSION: version },
          },
        );
      await expect(install()).rejects.toMatchObject({
        stderr: expect.stringContaining("Incompatible Refresh host version"),
      });
      await install("--accept-risk");
    }

    const port = await localPort();
    const origin = `http://127.0.0.1:${port}`;
    let providerInstances = settings?.providerInstances;
    if (captureReplayMcp) {
      const [capture, replay] = [
        new URL("../fixtures/m1c-plugin/captureReplayMcp.mjs", import.meta.url),
        new URL("../../../scripts/dev-replay-agent.ts", import.meta.url),
      ].map((url) => NodeURL.fileURLToPath(url));
      providerInstances = {
        ...providerInstances,
        [ProviderInstanceId.make("fixtureReplay")]: {
          displayName: "Replay (fixture)",
          driver: "acpRegistry",
          config: {
            source: "local",
            commandPath: process.execPath,
            commandArgs: ["--import", capture, replay],
            customModels: ["multi-turn"],
          },
        },
      };
    }
    if (replayAgent !== undefined) {
      // The ACP registry's GLM flavor records the replay's per-turn prompt counters.
      const commandPath = NodePath.join(home, `glm${NodePath.extname(process.execPath)}`);
      await NodeFSP.symlink(process.execPath, commandPath, "file");
      providerInstances = {
        ...providerInstances,
        [ProviderInstanceId.make("pluginReplay")]: {
          driver: "acpRegistry",
          displayName: "Replay (dev)",
          config: {
            source: "local",
            commandPath,
            commandArgs: [NodeURL.fileURLToPath(replayAgent), origin, testToken],
          },
        },
      };
    }
    if (settings !== undefined || providerInstances !== undefined) {
      await NodeFSP.writeFile(
        NodePath.join(stateDir, "settings.json"),
        JSON.stringify({ ...settings, providerInstances }),
      );
    }
    const start = async () => {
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
          browserOrigin ?? "http://127.0.0.1:9",
        ],
        {
          cwd: home,
          env: {
            PATH: NodePath.dirname(process.execPath),
            HOME: home,
            USERPROFILE: home,
            npm_config_offline: "true",
            npm_config_registry: "http://127.0.0.1:9",
            T3CODE_DEV_AUTH_TOKEN: testToken,
            REFRESH_HOST_VERSION: version,
            ...(browserOrigin === undefined ? {} : { T3CODE_DEV_ALLOWED_ORIGINS: browserOrigin }),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      const output = NodeReadline.createInterface({ input: child.stdout });
      const readiness = Promise.withResolvers<void>();
      let stdout = "";
      output.on("line", (line) => {
        stdout += `${line}\n`;
        if (line.startsWith("Connection string: ")) readiness.resolve();
      });
      const timeout = AbortSignal.timeout(15_000);
      const startupTimeout = new Promise<never>((_, reject) => {
        timeout.addEventListener(
          "abort",
          () => {
            reject(new Error(`Plugin test server startup timed out.\n${stderr}`));
          },
          { once: true },
        );
      });
      const stop = async () => {
        output.close();
        child.kill();
        await exited;
      };
      try {
        await Promise.race([
          readiness.promise,
          startupTimeout,
          exited.then((code) => {
            throw new Error(`Plugin test server exited with code ${code}.\n${stderr}`);
          }),
        ]);
        return { stop, logs: () => stdout + stderr };
      } catch (cause) {
        await stop();
        throw cause;
      }
    };
    let server = await start();
    try {
      const request = (
        method: "GET" | "POST",
        path: string,
        authenticated = true,
        body?: unknown,
      ) =>
        Effect.runPromise(
          HttpClient.execute(
            HttpClientRequest.make(method)(new URL(path, origin), {
              headers: {
                [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
                ...(authenticated ? { authorization: `Bearer ${testToken}` } : {}),
              },
            }).pipe((request) =>
              body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
            ),
          ).pipe(
            Effect.map((response) => Option.getOrThrow(HttpClientResponse.toWeb(response))),
            Effect.timeout("5 seconds"),
            Effect.provide(FetchHttpClient.layer),
          ),
        );
      await check({
        stateDir,
        origin,
        home,
        logs: () => server.logs(),
        outsideMcpAuthorization: () =>
          Effect.runPromise(
            Effect.gen(function* () {
              const auth = yield* EnvironmentAuth.EnvironmentAuth;
              const session = yield* auth.issueMcpClientSession({
                label: "Plugin host fixture",
                access: "read-only",
                peerLink: false,
                client: { deviceType: "bot" },
              });
              return `Bearer ${session.token}`;
            }).pipe(
              Effect.provide(
                EnvironmentAuth.layerRuntime.pipe(
                  Layer.provide(ServerConfig.layerTest(home, baseDir)),
                  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        cli: async (...args) => {
          const { stdout } = await run(process.execPath, [bin, ...args, "--base-dir", baseDir], {
            cwd: home,
            env: { PATH: NodePath.dirname(process.execPath), HOME: home, USERPROFILE: home },
          });
          return stdout;
        },
        get: (path, authenticated) => request("GET", path, authenticated),
        post: (path, body) => request("POST", path, true, body),
        restart: async () => {
          await server.stop();
          server = await start();
        },
      });
    } finally {
      await server.stop();
    }
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
}

export async function mcpClient(endpoint: string, authorization: string, mode?: "deferred-proxy") {
  const headers = new Headers({
    authorization,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...(mode === undefined ? {} : { "t3-tool-exposure": mode }),
  });
  let nextId = 0;
  const request = async (method: string, params: unknown = {}, notification = false) => {
    const id = ++nextId;
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id }), method, params }),
      signal: AbortSignal.timeout(5_000),
    });
    expect(response.status).toBe(notification ? 202 : 200);
    const session = response.headers.get("mcp-session-id");
    if (session !== null) headers.set("mcp-session-id", session);
    const messages = await Effect.runPromise(
      Stream.runCollect(responsePayloads(response, (cause) => new Cause.UnknownError(cause))),
    );
    return messages.find((message) => (message as { id?: number }).id === id) as {
      result?: { tools?: ReadonlyArray<{ name: string }> };
    };
  };
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "plugin-host-test", version: "1" },
  });
  headers.set("mcp-protocol-version", "2025-06-18");
  await request("notifications/initialized", {}, true);
  return request;
}

export const verifyPluginIsolation = () =>
  withHost("0.1.0", [{ ...valid, inspectContext: true }], async ({ get, post, stateDir }) => {
    expect((await get("/api/plugins/fixture.valid/ping", false)).status).toBe(401);
    expect((await get("/api/plugins", false)).status).toBe(401);
    const ping = await get("/api/plugins/fixture.valid/ping");
    expect(ping.status).toBe(200);
    const dataDir = NodePath.join(stateDir, "plugins-data", "fixture.valid");
    expect(await ping.json()).toEqual({
      ok: true,
      pluginId: "fixture.valid",
      dataDir,
      sqlitePath: NodePath.join(dataDir, "plugin.sqlite"),
    });
    expect(await (await get("/api/plugins/fixture.valid/context")).json()).toEqual([
      "dataDir",
      "onDispose",
      "pluginId",
      "registerHttpRoute",
      "sqlitePath",
    ]);
    const listing = await get("/api/plugins");
    expect(listing.status).toBe(200);
    const clientUrl = "/api/plugins/fixture.valid/client/client.mjs";
    expect(await listing.json()).toMatchObject({
      hostVersion: "0.1.0",
      plugins: [
        { pluginId: valid.id, status: "enabled", slots: ["sidebar", "main", "config"], clientUrl },
      ],
    });
    expect((await get(clientUrl, false)).status).toBe(401);
    const client = await get(clientUrl);
    expect(client.status).toBe(200);
    expect(client.headers.get("content-type")).toMatch(/javascript/);
    expect(await client.text()).toBe(
      await NodeFSP.readFile(NodePath.join(valid.directory, "client.mjs"), "utf8"),
    );
    expect((await get("/api/plugins/fixture.valid/client/server.mjs")).status).toBe(404);
    expect((await get("/api/plugins/fixture.valid/client/missing.mjs")).status).toBe(404);
    expect((await post(clientUrl)).status).toBe(404);
  });

export const verifyManagement = () =>
  withHost("0.1.0", [{ ...valid, status: "disabled" }], async ({ get, post, stateDir }) => {
    const endpoint = "/api/plugins/fixture.valid";
    const listing = (await (await get("/api/plugins")).json()) as ActivePluginsResponse;
    expect(listing.plugins).toMatchObject([{ pluginId: valid.id, status: "disabled" }]);
    expect((await post(`${endpoint}/_host/enable`)).status).toBe(204);
    const config = `${endpoint}/config`;
    expect((await get(config, false)).status).toBe(401);
    const values = {
      enabledFeature: false,
      apiEndpoint: "https://example.invalid/saved",
      refreshInterval: 42,
      mode: "detailed",
    };
    expect((await post(config, { values })).status).toBe(200);
    expect((await post(config, { values: { ...values, mode: "invalid" } })).status).toBe(400);
    expect(await (await get(config)).json()).toEqual({ pluginId: valid.id, values });
    const configPath = NodePath.join(stateDir, "plugins-data", valid.id, "config.json");
    expect(JSON.parse(await NodeFSP.readFile(configPath, "utf8"))).toEqual(values);
    expect((await post(pluginHostActionPath(valid.id, "disable"))).status).toBe(204);
    expect(await (await get("/api/plugins")).json()).toMatchObject({
      plugins: [{ pluginId: valid.id, title: "Valid Fixture Plugin", status: "disabled" }],
    });
    expect((await post(pluginHostActionPath(valid.id, "enable"))).status).toBe(204);
    expect((await post(`${endpoint}/_host/uninstall`)).status).toBe(204);
    expect(await (await get("/api/plugins")).json()).toMatchObject({ plugins: [] });
    expect((await get(`${endpoint}/client/client.mjs`)).status).toBe(404);
    expect(JSON.parse(await NodeFSP.readFile(configPath, "utf8"))).toEqual(values);
  });

export const verifyRenderFailure = () =>
  withHost("0.1.0", [valid], async ({ get, post, stateDir }) => {
    const list = async () =>
      ((await (await get("/api/plugins")).json()) as ActivePluginsResponse).plugins;
    const activationId = (await list())[0]?.activationId;
    expect(activationId).toBeDefined();
    const report = { activationId, message: "Sidebar stopped rendering" };
    const path = pluginHostActionPath(valid.id, "render-failure");
    expect((await post(path, report)).status).toBe(204);
    expect(await list()).toMatchObject([
      {
        pluginId: valid.id,
        status: "safe_disabled",
        failureStage: "render",
        lastError: report.message,
      },
    ]);
    expect(
      JSON.parse(await NodeFSP.readFile(pluginRegistryPath(stateDir), "utf8")).plugins,
    ).toMatchObject([
      { id: valid.id, status: "safe_disabled", failureStage: "render", lastError: report.message },
    ]);
    expect((await post(pluginHostActionPath(valid.id, "enable"))).status).toBe(204);
    expect((await post(path, report)).status).toBe(204);
    expect(await list()).toMatchObject([{ pluginId: valid.id, status: "enabled" }]);
  });

export const verifyAcceptedRiskAtBoot = () =>
  withHost(
    "0.2.0",
    [
      {
        directory: PLUGIN_FIXTURES.incompatible,
        id: "fixture.incompatible",
        installWithRisk: true,
      },
      {
        directory: PLUGIN_FIXTURES.activateThrow,
        id: "fixture.activate-throw",
        installWithRisk: true,
      },
      valid,
    ],
    async ({ get, stateDir }) => {
      expect(await (await get("/api/plugins")).json()).toMatchObject({
        hostVersion: "0.2.0",
        plugins: [
          {
            pluginId: valid.id,
            status: "safe_disabled",
            lastError: expect.stringContaining("Incompatible Refresh host version"),
          },
          { pluginId: "fixture.incompatible", status: "enabled" },
          {
            pluginId: "fixture.activate-throw",
            status: "safe_disabled",
            lastError: expect.stringMatching(/activation/i),
          },
        ],
      });
      expect(
        JSON.parse(await NodeFSP.readFile(pluginRegistryPath(stateDir), "utf8")).plugins,
      ).toContainEqual(
        expect.objectContaining({
          id: "fixture.incompatible",
          status: "enabled",
          acceptedRisk: true,
        }),
      );
    },
  );

export async function verifyCrossOriginClient() {
  const web = NodeHttp.createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<!doctype html><title>Refresh web</title>");
  });
  await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  try {
    const address = web.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected a TCP web origin.");
    const browserOrigin = `http://127.0.0.1:${address.port}`;
    await withHost(
      "0.1.0",
      [valid],
      async ({ origin }) => {
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage();
          const corsErrors: string[] = [];
          page.on("console", (message) => {
            if (message.type() === "error") corsErrors.push(message.text());
          });
          await page.goto(browserOrigin);
          const asset = await page
            .evaluate(
              async ({ origin, token }) => {
                const headers = { authorization: `Bearer ${token}` };
                const list = await fetch(`${origin}/api/plugins`, { headers });
                const { plugins } = (await list.json()) as ActivePluginsResponse;
                const url = new URL(plugins[0]!.clientUrl!, origin);
                const unauthenticated = await fetch(url);
                const authenticated = await fetch(url, { headers });
                return {
                  serverOrigin: url.origin,
                  unauthorized: unauthenticated.status,
                  client: authenticated.status,
                  moduleUrl: URL.createObjectURL(await authenticated.blob()),
                };
              },
              { origin, token: testToken },
            )
            .catch((cause: unknown) => {
              throw new Error(corsErrors.join("\n"), { cause });
            });
          const { moduleUrl, ...statuses } = asset;
          // Pass the browser-side import as source so Vite does not rewrite it to an SSR import.
          const slots = await page.evaluate<string[]>(`import(${JSON.stringify(moduleUrl)}).then(
            ({ slots }) => Object.keys(slots).sort(),
          ).finally(() => URL.revokeObjectURL(${JSON.stringify(moduleUrl)}))`);
          const result = { ...statuses, slots };
          expect(new URL(page.url()).origin).not.toBe(result.serverOrigin);
          expect(result).toEqual({
            serverOrigin: origin,
            unauthorized: 401,
            client: 200,
            slots: ["config", "main", "sidebar"],
          });
        } finally {
          await browser.close();
        }
      },
      { browserOrigin },
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      web.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

export const verifySafeMode = () =>
  withHost(
    "0.1.0",
    [
      { directory: PLUGIN_FIXTURES.activateThrow, id: "fixture.activate-throw" },
      {
        directory: PLUGIN_FIXTURES.activateThrow,
        id: "fixture.reject",
        activateSource: `export async function activate(ctx) {
        ctx.registerHttpRoute("/before-crash", () => Response.json({ ok: true }));
        throw new Error("Async activation failed");
      }`,
      },
      {
        directory: PLUGIN_FIXTURES.activateThrow,
        id: "fixture.timeout",
        activateSource: `export function activate(ctx) {
        ctx.registerHttpRoute("/before-crash", () => Response.json({ ok: true }));
        return new Promise(() => {});
      }`,
      },
      valid,
    ],
    async ({ get, stateDir }) => {
      const failures = [
        ["fixture.activate-throw", "Simulated plugin activation crash"],
        ["fixture.reject", "Async activation failed"],
        ["fixture.timeout", "timed out"],
      ] as const;
      const listing = await (await get("/api/plugins")).json();
      const registry = JSON.parse(await NodeFSP.readFile(pluginRegistryPath(stateDir), "utf8"));
      for (const [id, reason] of failures) {
        const expectation = {
          status: "safe_disabled",
          failureStage: "activation",
          lastError: expect.stringContaining(reason),
        };
        expect(listing).toMatchObject({
          plugins: expect.arrayContaining([
            expect.objectContaining({ pluginId: id, ...expectation }),
          ]),
        });
        expect(registry.plugins).toContainEqual(expect.objectContaining({ id, ...expectation }));
        expect((await get(`/api/plugins/${id}/before-crash`)).status).toBe(404);
      }
      expect((await get("/api/plugins/fixture.valid/ping")).status).toBe(200);
      expect((await get("/api/orchestration/shell")).status).toBe(200);
    },
  );

export const verifyHostUpgrade = () =>
  withHost("0.2.0", [valid], async ({ get, stateDir }) => {
    const failure = {
      status: "safe_disabled",
      failureStage: "compatibility",
      lastError: expect.stringContaining(
        "Incompatible Refresh host version 0.2.0; plugin requires ^0.1.0",
      ),
    };
    expect(await (await get("/api/plugins")).json()).toMatchObject({
      hostVersion: "0.2.0",
      plugins: [{ pluginId: valid.id, ...failure }],
    });
    expect(JSON.parse(await NodeFSP.readFile(pluginRegistryPath(stateDir), "utf8"))).toMatchObject({
      plugins: [{ id: valid.id, ...failure }],
    });
    expect((await get("/api/plugins/fixture.valid/ping")).status).toBe(404);
    expect((await get("/api/orchestration/shell")).status).toBe(200);
  });
