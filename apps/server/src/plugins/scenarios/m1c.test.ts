// @effect-diagnostics nodeBuiltinImport:off -- Host the S8 model endpoint and read the S9 Replay connection details.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import {
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  pluginConfigEndpointPath,
  pluginHostActionPath,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { openPluginThread } from "../../../../web/src/plugins/openThread.ts";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { mcpClient, withHost } from "../host/host.testkit.ts";
import { pluginConfigPath, pluginDataDir } from "../paths.ts";

const fixture = { directory: PLUGIN_FIXTURES.m1c, id: "fixture.m1c" };
const route = (suffix: string) => `/api/plugins/${fixture.id}/${suffix}`;
const configEndpoint = pluginConfigEndpointPath(fixture.id);
const turnRequest = { projectId: "fixture-project", title: "Fixture", key: "k1", prompt: "Hi" };
const decodeStarted = Schema.decodeUnknownSync(
  Schema.Struct({ result: Schema.Struct({ threadId: Schema.String, turnId: Schema.String }) }),
);
const decodeSnapshot = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadDetailSnapshot),
);
const decodeShellSnapshot = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot),
);
const replayAgent = new URL("../fixtures/m1c-plugin/thread-replay.mjs", import.meta.url);
const replayModel = { instanceId: ProviderInstanceId.make("pluginReplay"), model: "plugin-turn" };
const disabledReplayId = ProviderInstanceId.make("blockedReplay");
const outputSchema = {
  type: "object",
  properties: { verdict: { type: "string" } },
  required: ["verdict"],
};

const toolDefinition = {
  name: "add_entry",
  description: "Adds an amount",
  inputSchema: {
    type: "object",
    properties: { amount: { type: "number" } },
    required: ["amount"],
  },
};

const createReplayProject = async ({
  post,
  stateDir,
}: Pick<Parameters<Parameters<typeof withHost>[2]>[0], "post" | "stateDir">) => {
  const project = await post("/api/projects/mutate", {
    type: "project.create",
    commandId: "create-m1c-fixture-project",
    projectId: turnRequest.projectId,
    title: "Fixture Project",
    workspaceRoot: `${stateDir}/fixture-project`,
    createWorkspaceRootIfMissing: true,
    defaultModelSelection: replayModel,
  });
  expect(project.status).toBe(200);
};

async function replayMcpConnection({
  post,
  cli,
  home,
}: Parameters<Parameters<typeof withHost>[2]>[0]) {
  expect(
    (
      await post("/api/projects/mutate", {
        type: "project.create",
        commandId: "mcp-fixture-project-create",
        projectId: "mcp-fixture-project",
        title: "MCP fixture project",
        workspaceRoot: home,
      })
    ).status,
  ).toBe(200);
  const { threadId } = JSON.parse(
    await cli(
      "thread",
      "start",
      "mcp-fixture-project",
      "Test plugin tools",
      "--provider",
      "fixtureReplay",
      "--model",
      "multi-turn",
      "--wait",
      "--json",
    ),
  );
  const { endpoint, authorization } = JSON.parse(
    await NodeFSP.readFile(NodePath.join(home, "replay-mcp.json"), "utf8"),
  );
  return { threadId, endpoint, authorization };
}

describe("M1c scenarios index", () => {
  it("exposes the capability facades during activation and passes exact route matches", () =>
    withHost(
      "0.1.0",
      [
        {
          ...fixture,
          manifest: { lifecycle: { activateTimeoutMs: 20_000 } },
          scenario: { probeActivation: true },
        },
      ],
      async ({ get }) => {
        const activation = await get(route("activation"));
        expect(activation.status).toBe(200);
        expect(await activation.json()).toEqual({
          result: {
            threads: { error: "Thread fixture-thread was not found." },
            textGeneration: "function",
            tools: { result: { exposedName: "plugin_fixture_m1c_echo" } },
          },
        });
        expect(await (await get(route("match"))).json()).toEqual({
          result: { params: {}, authorization: null, cookie: null, dpop: null },
        });
      },
    ));

  it("S1: activation reads filtered, frozen config with defaults", () =>
    withHost(
      "0.1.0",
      [
        {
          ...fixture,
          config: { limit: 5, stray: 1, region: "invalid" },
          scenario: { probeConfig: true },
        },
      ],
      async ({ get }) => {
        const response = await get(route("read-config"));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ result: { region: "cn", limit: 5 } });
        expect(await (await get(route("config-mutation"))).json()).toEqual({
          result: { error: expect.stringContaining("read only") },
        });
      },
    ));

  it("S1: activation publishes within timeout", () =>
    withHost("0.1.0", [fixture], async ({ get }) => {
      expect((await get(route("match"))).status).toBe(200);
      expect(await (await get("/api/plugins")).json()).toMatchObject({
        plugins: [{ pluginId: fixture.id, status: "enabled" }],
      });
    }));

  it("S2: saving config reactivates the plugin with the new values", () =>
    withHost(
      "0.1.0",
      [{ ...fixture, config: { limit: 5 }, scenario: { probeActivation: true } }],
      async (host) => {
        const { get, post, stateDir } = host;
        const readConfig = async () => (await get(route("read-config"))).json();
        const { endpoint, authorization } = await replayMcpConnection(host);
        const rpc = await mcpClient(endpoint, authorization);
        const toolNames = async () =>
          (await rpc("tools/list")).result!.tools!.map(({ name }) => name);
        const activationTool = "plugin_fixture_m1c_echo";

        expect(await readConfig()).toEqual({ result: { region: "cn", limit: 5 } });
        expect(await toolNames()).toContain(activationTool);
        expect((await post(configEndpoint, { values: { limit: 9 } })).status).toBe(200);
        expect(await readConfig()).toEqual({ result: { region: "cn", limit: 9 } });
        expect(await toolNames()).toContain(activationTool);
        expect(await (await get("/api/plugins")).json()).toMatchObject({
          plugins: [{ pluginId: fixture.id, status: "enabled" }],
        });
        expect(
          await NodeFSP.readFile(
            NodePath.join(pluginDataDir(stateDir, fixture.id), "disposed"),
            "utf8",
          ),
        ).toBe("disposed\n");
      },
      { captureReplayMcp: true },
    ));

  it("S3: failed reactivation and disablement withdraw routes and tools", () => {
    const other = { ...fixture, id: "fixture.other" };
    return withHost(
      "0.1.0",
      [{ ...fixture, scenario: { rejectLimit: -1 } }, other],
      async (host) => {
        const { get, post, stateDir } = host;
        const otherRoute = `/api/plugins/${other.id}`;
        const name = "plugin_fixture_m1c_add_entry";
        const otherName = "plugin_fixture_other_add_entry";
        expect(await (await post(route("register"), toolDefinition)).json()).toEqual({
          result: { exposedName: name },
        });
        expect(await (await post(`${otherRoute}/register`, toolDefinition)).json()).toEqual({
          result: { exposedName: otherName },
        });
        const { endpoint, authorization } = await replayMcpConnection(host);
        const rpc = await mcpClient(endpoint, authorization);
        const toolNames = async () =>
          (await rpc("tools/list")).result!.tools!.map(({ name }) => name);
        expect(await toolNames()).toEqual(expect.arrayContaining([name, otherName]));
        expect((await get(route("read-config"))).status).toBe(200);
        expect((await get(`${otherRoute}/read-config`)).status).toBe(200);

        const values = { limit: -1 };
        expect((await post(configEndpoint, { values })).status).toBe(200);
        expect(await (await get("/api/plugins")).json()).toMatchObject({
          plugins: [
            {
              pluginId: fixture.id,
              status: "safe_disabled",
              failureStage: "activation",
              lastError: "Fixture rejected the configured limit.",
            },
            { pluginId: other.id, status: "enabled" },
          ],
        });
        expect((await get(route("read-config"))).status).toBe(404);
        const remainingTools = await toolNames();
        expect(remainingTools).not.toContain(name);
        expect(remainingTools).toContain(otherName);
        expect(
          JSON.parse(await NodeFSP.readFile(pluginConfigPath(stateDir, fixture.id), "utf8")),
        ).toEqual(values);

        expect((await post(pluginHostActionPath(other.id, "disable"))).status).toBe(204);
        expect((await get(`${otherRoute}/read-config`)).status).toBe(404);
        expect(await toolNames()).not.toContain(otherName);
        expect(
          await NodeFSP.readFile(
            NodePath.join(pluginDataDir(stateDir, other.id), "disposed"),
            "utf8",
          ),
        ).toBe("disposed\n");

        expect(await (await get(configEndpoint)).json()).toEqual({ pluginId: fixture.id, values });
        expect((await post(configEndpoint, { values: { limit: 5 } })).status).toBe(200);
        expect(await (await get(route("read-config"))).json()).toEqual({
          result: { region: "cn", limit: 5 },
        });
      },
      { captureReplayMcp: true },
    );
  });

  it("S4: publishes within a custom deadline and discards a timed-out activation", () => {
    const slow = { ...fixture, scenario: { activationDelayMs: 8_000 } };
    const timedOut = "fixture.timeout";
    const timedOutRoute = `/api/plugins/${timedOut}/match`;
    return withHost(
      "0.1.0",
      [
        { ...slow, manifest: { lifecycle: { activateTimeoutMs: 20_000 } } },
        { ...slow, id: timedOut, status: "disabled" },
      ],
      async (host) => {
        const { get, cli, home, stateDir } = host;
        const { endpoint, authorization } = await replayMcpConnection(host);
        const rpc = await mcpClient(endpoint, authorization);
        const listNames = async () =>
          (await rpc("tools/list")).result!.tools!.map(({ name }) => name);
        expect((await get(route("match"))).status).toBe(200);
        expect(await listNames()).toContain("plugin_fixture_m1c_staged");

        const dataDir = pluginDataDir(stateDir, timedOut);
        await NodeFSP.mkdir(dataDir, { recursive: true });
        const started = (async () => {
          for await (const { filename } of NodeFSP.watch(dataDir, {
            signal: AbortSignal.timeout(15_000),
          })) {
            if (filename === "activation-started") return;
          }
        })();
        const enabled = cli("plugin", "enable", timedOut).catch((error: unknown) => error);
        await started;
        expect((await get(timedOutRoute)).status).toBe(404);
        expect(await listNames()).not.toContain("plugin_fixture_timeout_staged");
        expect(await enabled).toMatchObject({ code: 1 });

        expect(await (await get("/api/plugins")).json()).toMatchObject({
          plugins: [
            { pluginId: fixture.id, status: "enabled" },
            {
              pluginId: timedOut,
              status: "safe_disabled",
              failureStage: "activation",
              lastError: expect.stringContaining("Plugin activation timed out after 5000 ms"),
            },
          ],
        });
        expect((await get(timedOutRoute)).status).toBe(404);
        expect(await listNames()).not.toContain("plugin_fixture_timeout_staged");
        expect(await NodeFSP.readFile(NodePath.join(dataDir, "disposed"), "utf8")).toBe(
          "disposed\n",
        );

        const invalid = NodePath.join(home, "invalid-lifecycle");
        await NodeFSP.mkdir(invalid);
        await NodeFSP.writeFile(
          NodePath.join(invalid, "package.json"),
          JSON.stringify({
            name: "invalid-lifecycle",
            version: "1.0.0",
            engines: { refresh: "*" },
            refresh: {
              id: "invalid-lifecycle",
              title: "Invalid lifecycle",
              slots: [],
              lifecycle: { activateTimeoutMs: 120_000 },
            },
          }),
        );
        await expect(cli("plugin", "add", invalid, "--link")).rejects.toMatchObject({
          stderr: expect.stringMatching(
            /(?=[\s\S]*activateTimeoutMs)(?=[\s\S]*1000)(?=[\s\S]*60000)/u,
          ),
        });
      },
      { captureReplayMcp: true },
    );
  });

  it("rejects route and cleanup registration after activation while allowing tools", () =>
    withHost(
      "0.1.0",
      [{ ...fixture, scenario: { routes: { "late-registration": "lateRegistration" } } }],
      async ({ get }) => {
        expect(await (await get(route("late-registration"))).json()).toEqual({
          result: {
            route: { error: "registerHttpRoute can only be called during activate(ctx)." },
            dispose: { error: "onDispose can only be called during activate(ctx)." },
            tool: { result: { exposedName: "plugin_fixture_m1c_late" } },
          },
        });
        expect((await get(route("late"))).status).toBe(404);
      },
    ));

  it("warns when cleanup times out and completes disablement", () =>
    withHost(
      "0.1.0",
      [
        {
          ...fixture,
          manifest: { lifecycle: { disposeTimeoutMs: 100 } },
          scenario: { hangDispose: true },
        },
      ],
      async ({ get, post, logs, stateDir }) => {
        expect((await post(pluginHostActionPath(fixture.id, "disable"))).status).toBe(204);
        expect(
          logs()
            .split("\n")
            .find((line) => line.includes("Plugin cleanup timed out")),
        ).toMatch(/WARN .*Plugin cleanup timed out after 100 ms/u);
        expect(
          await NodeFSP.readFile(
            NodePath.join(pluginDataDir(stateDir, fixture.id), "disposed"),
            "utf8",
          ),
        ).toBe("disposed\n");
        expect(await (await get("/api/plugins")).json()).toMatchObject({
          plugins: [{ pluginId: fixture.id, status: "disabled" }],
        });
      },
    ));

  it("S5: dispatches plugin route patterns and rejects equivalent registrations", () =>
    withHost(
      "0.1.0",
      [
        {
          ...fixture,
          scenario: {
            routes: {
              items: "match",
              "items/:id": "match",
              "items/special": "match",
              "files/*": "match",
            },
          },
        },
        {
          ...fixture,
          id: "fixture.duplicate-routes",
          scenario: { routes: { "items/:id": "match", "items/:key": "match" } },
        },
      ],
      async ({ get }) => {
        for (const [path, match] of [
          ["items", { params: {} }],
          ["items/42", { params: { id: "42" } }],
          ["items/special", { params: {} }],
          ["files/a/b.txt", { params: {}, rest: "a/b.txt" }],
        ] as const) {
          const response = await get(route(path));
          expect(response.status, path).toBe(200);
          expect(await response.json(), path).toEqual({
            result: { ...match, authorization: null, cookie: null, dpop: null },
          });
        }
        expect((await get(route("items/42/x"))).status).toBe(404);
        expect((await get(route("items/42"), false)).status).toBe(401);
        expect((await get("/api/plugins/fixture.unknown/items/42")).status).toBe(404);

        expect(await (await get("/api/plugins")).json()).toMatchObject({
          plugins: expect.arrayContaining([
            expect.objectContaining({
              pluginId: "fixture.duplicate-routes",
              status: "safe_disabled",
              failureStage: "activation",
              lastError: expect.stringContaining("路由重复"),
            }),
          ]),
        });
        expect((await get("/api/plugins/fixture.duplicate-routes/items/42")).status).toBe(404);
      },
    ));

  it("S6: a plugin can retry a native turn and wait for its recorded result", () =>
    withHost(
      "0.1.0",
      [fixture],
      async ({ get, post, restart, stateDir }) => {
        await createReplayProject({ post, stateDir });
        const input = { ...turnRequest, outputSchema };
        const start = async () => (await post(route("start"), input)).json();
        const [first, duplicate] = await Promise.all([start(), start()]);
        expect(first).toEqual({
          result: { threadId: expect.any(String), turnId: expect.any(String) },
        });
        expect(duplicate).toEqual(first);
        const { result: turn } = decodeStarted(first);
        const snapshot = async () =>
          decodeSnapshot(
            await (
              await get(`/api/orchestration/threads/${encodeURIComponent(turn.threadId)}`)
            ).json(),
          ).projection;

        expect(await (await post(route("abort-result"), turn)).json()).toEqual({
          error: "Turn wait aborted.",
        });
        const waiting = await snapshot();
        expect(waiting.runs).toMatchObject([
          {
            id: turn.turnId,
            status: expect.stringMatching(/^(preparing|queued|starting|running)$/u),
          },
        ]);

        const pendingResult = post(route("result"), turn);
        await post(route("release-replay"));
        const result = await (await pendingResult).json();
        const completedSnapshot = await snapshot();
        const failure = completedSnapshot.turnItems.find((item) => item.type === "error")?.failure;
        expect(result, failure?.message).toEqual({
          result: {
            ending: "completed",
            reply: "Review complete.",
            output: { verdict: "pass" },
            usage: { usedTokens: 1200, inputTokens: 1000, outputTokens: 200 },
          },
        });

        await restart();
        expect(await start()).toEqual(first);
        const shell = decodeShellSnapshot(
          await (await get("/api/orchestration/shell?compactShell=1&compactIds=1")).json(),
        );
        expect(
          shell.threads.filter((thread) => thread.projectId === turnRequest.projectId),
        ).toMatchObject([
          {
            id: turn.threadId,
            title: turnRequest.title,
            createdBy: "system",
            pluginOrigin: { pluginId: fixture.id },
          },
        ]);
        const completed = await snapshot();
        expect(completed.thread).toMatchObject({
          createdBy: "system",
          pluginOrigin: { pluginId: fixture.id },
        });
        expect(completed.messages.filter((message) => message.role === "user")).toMatchObject([
          { text: turnRequest.prompt, id: completed.runs[0]?.userMessageId },
        ]);
        expect(completed.runs).toMatchObject([{ id: turn.turnId, status: "completed" }]);
      },
      { replayAgent },
    ));

  it("S7: deactivating the plugin releases its result wait and leaves the native turn running", () =>
    withHost(
      "0.1.0",
      [fixture],
      async ({ get, post, stateDir }) => {
        await createReplayProject({ post, stateDir });
        const { result: turn } = decodeStarted(
          await (await post(route("start"), turnRequest)).json(),
        );
        const pendingResult = post(route("result"), turn);
        expect(await (await get(route("wait-started"))).json()).toEqual({ result: true });

        expect((await post(pluginHostActionPath(fixture.id, "disable"))).status).toBe(204);
        expect(await (await pendingResult).json()).toEqual({ error: "插件已停用" });

        const path = `/api/orchestration/threads/${encodeURIComponent(turn.threadId)}`;
        const { projection } = decodeSnapshot(await (await get(path)).json());
        expect(projection.runs).toMatchObject([{ id: turn.turnId, status: "running" }]);
        const shell = decodeShellSnapshot(await (await get("/api/orchestration/shell")).json());
        expect(shell.threads).toContainEqual(
          expect.objectContaining({
            id: turn.threadId,
            activeRunId: turn.turnId,
            latestRunStopRequested: false,
          }),
        );
      },
      { replayAgent },
    ));

  it("S7: reports an unsuccessful turn and sends a new turn after each terminal ending", () =>
    withHost(
      "0.1.0",
      [fixture],
      async ({ get, post, stateDir }) => {
        await createReplayProject({ post, stateDir });

        const call = async (action: string, input?: unknown) =>
          (await post(route(action), input)).json();
        const failed = decodeStarted(
          await call("start", { ...turnRequest, prompt: "Fail this replay turn." }),
        ).result;
        expect(await call("result", failed)).toMatchObject({
          result: {
            ending: "failed",
            detail: expect.stringContaining("Fixture replay turn failed."),
          },
        });

        const send = (key: string, prompt: string) =>
          call("send", { threadId: failed.threadId, key, prompt, outputSchema });
        const held = decodeStarted(await send("held", "Hold this replay turn.")).result;
        expect(held.threadId).toBe(failed.threadId);
        expect(held.turnId).not.toBe(failed.turnId);
        expect((await get(route("replay-started"))).status).toBe(200);

        const detailPath = `/api/orchestration/threads/${encodeURIComponent(failed.threadId)}`;
        const snapshot = async () =>
          decodeSnapshot(await (await get(detailPath)).json()).projection;
        expect(await call("interrupt", failed)).toEqual({ result: true });
        expect((await snapshot()).runs).toContainEqual(
          expect.objectContaining({ id: held.turnId, status: "running" }),
        );
        expect(await call("interrupt", held)).toEqual({ result: true });
        expect(await call("result", held)).toMatchObject({ result: { ending: "interrupted" } });

        const [first, retry] = await Promise.all([
          send("resume", "Resume after the interruption."),
          send("resume", "Resume after the interruption."),
        ]);
        expect(retry).toEqual(first);
        const resumed = decodeStarted(first).result;
        await call("release-replay");
        expect(await call("result", resumed)).toMatchObject({
          result: { ending: "completed", reply: "Review complete.", output: { verdict: "pass" } },
        });

        const followUp = decodeStarted(
          await send("follow-up", "Follow up after completion."),
        ).result;
        expect(await call("result", followUp)).toMatchObject({ result: { ending: "completed" } });
        const recorded = await snapshot();
        expect(recorded.runs).toMatchObject([
          { id: failed.turnId, status: "failed" },
          { id: held.turnId, status: "interrupted" },
          { id: resumed.turnId, status: "completed" },
          { id: followUp.turnId, status: "completed" },
        ]);
        expect(recorded.messages.filter((message) => message.role === "user")).toMatchObject([
          { text: "Fail this replay turn." },
          { text: "Hold this replay turn." },
          { text: "Resume after the interruption." },
          { text: "Follow up after completion." },
        ]);
      },
      { replayAgent },
    ));

  it("S7: rejects missing projects, disabled providers and missing models before writing", () =>
    withHost(
      "0.1.0",
      [fixture],
      async ({ get, post, stateDir }) => {
        const project = await post("/api/projects/mutate", {
          type: "project.create",
          commandId: "create-s7-validation-project",
          projectId: turnRequest.projectId,
          title: "Fixture Project",
          workspaceRoot: `${stateDir}/fixture-project`,
          createWorkspaceRootIfMissing: true,
        });
        expect(project.status).toBe(200);

        const readThreads = async () => {
          const { threads, archivedThreads } = decodeShellSnapshot(
            await (await get("/api/orchestration/shell")).json(),
          );
          return { threads, archivedThreads };
        };
        const before = await readThreads();
        expect(before).toEqual({ threads: [], archivedThreads: [] });
        const disabledModel = { ...replayModel, instanceId: disabledReplayId };
        for (const [input, error] of [
          [
            { ...turnRequest, projectId: "missing-project" },
            /project missing-project .*not found/iu,
          ],
          [
            { ...turnRequest, model: disabledModel },
            /provider instance "blockedReplay" is disabled/iu,
          ],
          [turnRequest, /no usable model/iu],
        ] as const) {
          expect(await (await post(route("start"), input)).json()).toEqual({
            error: expect.stringMatching(error),
          });
          expect(await readThreads()).toEqual(before);
        }

        const { result: turn } = decodeStarted(
          await (
            await post(route("start"), {
              ...turnRequest,
              model: replayModel,
              prompt: "Fail this replay turn.",
            })
          ).json(),
        );
        expect(await (await post(route("result"), turn)).json()).toMatchObject({
          result: { ending: "failed" },
        });
        const detailPath = `/api/orchestration/threads/${encodeURIComponent(turn.threadId)}`;
        const snapshot = async () =>
          decodeSnapshot(await (await get(detailPath)).json()).projection;
        const recorded = await snapshot();
        for (const [model, error] of [
          [disabledModel, /provider instance "blockedReplay" is disabled/iu],
          [undefined, /no usable model/iu],
        ] as const) {
          expect(
            await (
              await post(route("send"), {
                threadId: turn.threadId,
                key: "rejected",
                prompt: "This message must not be persisted.",
                model,
              })
            ).json(),
          ).toEqual({ error: expect.stringMatching(error) });
          const after = await snapshot();
          expect(after.runs).toEqual(recorded.runs);
          expect(after.messages).toEqual(recorded.messages);
        }
      },
      {
        replayAgent,
        settings: {
          defaultModelSelection: null,
          fallbackModelSelection: null,
          providerInstances: {
            [disabledReplayId]: {
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: false,
              config: { source: "local", commandPath: process.execPath },
            },
          },
        },
      },
    ));

  it("S8: text generation forwards the prompt and uses the configured model without a thread", async () => {
    const prompt = "  把这句话分为 A 或 B：…\n";
    const instanceId = ProviderInstanceId.make("devReplay");
    const model = { instanceId, model: "showcase" };
    const requests: unknown[] = [];
    const failure = "Replay fixture generation failed";
    await using generator = NodeHttp.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.setHeader("content-type", "application/json");
      if (requests.length === 2) {
        response.writeHead(400).end(JSON.stringify({ error: { message: failure } }));
      } else {
        response.end(
          JSON.stringify({ choices: [{ message: { content: '{"transcription":"A"}' } }] }),
        );
      }
    });
    await new Promise<void>((resolve) => generator.listen(0, "127.0.0.1", resolve));
    const address = generator.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP port.");

    await withHost(
      "0.1.0",
      [fixture],
      async ({ get, post }) => {
        const readThreads = async () => {
          const response = await get("/api/orchestration/shell");
          expect(response.status).toBe(200);
          const { threads, archivedThreads } = decodeShellSnapshot(await response.json());
          return { threads, archivedThreads };
        };
        const before = await readThreads();
        expect(before).toEqual({ threads: [], archivedThreads: [] });

        const generate = async () => {
          const response = await post(route("generate"), { prompt });
          expect(response.status).toBe(200);
          return response.json();
        };
        expect(await generate()).toEqual({ result: { text: "A" } });
        expect(await generate()).toEqual({ error: expect.stringContaining(failure) });
        const expectedRequest = {
          model: model.model,
          messages: [{ role: "user", content: prompt }],
        };
        expect(requests).toEqual([expectedRequest, expectedRequest]);
        expect(await readThreads()).toEqual(before);
      },
      {
        settings: {
          textGenerationModelSelection: model,
          textGenerators: {
            [instanceId]: {
              kind: "openaiCompatible",
              label: "Replay (S8)",
              baseUrl: `http://127.0.0.1:${address.port}/v1`,
              apiKey: "",
              enabled: true,
            },
          },
        },
      },
    );
  });

  it("S9: lists and calls plugin tools until disposal or disablement", () => {
    const name = "plugin_fixture_m1c_add_entry";
    const other = { ...fixture, id: "fixture-m1c" };
    return withHost(
      "0.1.0",
      [fixture, other],
      async (host) => {
        const { post, outsideMcpAuthorization } = host;
        const register = (path = route("register"), definition = toolDefinition) =>
          post(path, definition).then((response) => response.json());
        expect(await register()).toEqual({ result: { exposedName: name } });

        const { threadId, endpoint, authorization } = await replayMcpConnection(host);
        const rpc = await mcpClient(endpoint, authorization);
        const list = async () => (await rpc("tools/list")).result!.tools!;
        const args = { amount: 3 };
        const call = () => rpc("tools/call", { name, arguments: args });
        const expected = {
          result: {
            content: [{ type: "text", text: JSON.stringify({ args, call: { threadId } }) }],
          },
        };
        expect((await list()).filter((tool) => tool.name === name)).toEqual([
          expect.objectContaining({ name, inputSchema: toolDefinition.inputSchema }),
        ]);
        expect(await call()).toMatchObject(expected);

        const outside = await mcpClient(endpoint, await outsideMcpAuthorization());
        expect(
          (await outside("tools/list")).result!.tools!.some((tool) => tool.name === name),
        ).toBe(false);
        expect(await outside("tools/call", { name, arguments: args })).toMatchObject({
          error: { message: `Tool '${name}' not found` },
        });

        const proxy = await mcpClient(endpoint, authorization, "deferred-proxy");
        expect(
          await proxy("tools/call", { name: "tool_search", arguments: { query: name } }),
        ).toMatchObject({
          result: {
            structuredContent: { tools: [{ name, inputSchema: toolDefinition.inputSchema }] },
          },
        });
        expect(
          await proxy("tools/call", { name: "tool_call", arguments: { name, arguments: args } }),
        ).toMatchObject(expected);

        const competingRoute = `/api/plugins/${other.id}/register`;
        expect(await register(competingRoute)).toEqual({
          error: `MCP tool name already registered: ${name}`,
        });
        expect(
          await register(competingRoute, { ...toolDefinition, name: "orchestrator_capabilities" }),
        ).toEqual({
          error: "MCP tool name already registered: orchestrator_capabilities",
        });
        expect(await call()).toMatchObject(expected);

        const unavailable = {
          result: { isError: true, content: [{ type: "text", text: `Tool unavailable: ${name}` }] },
        };
        expect(await (await post(route("dispose-tool"), { name })).json()).toEqual({
          result: true,
        });
        expect((await list()).some((tool) => tool.name === name)).toBe(false);
        expect(await call()).toMatchObject(unavailable);

        const description = "Adds an amount after re-registration";
        expect(await register(route("register"), { ...toolDefinition, description })).toEqual({
          result: { exposedName: name },
        });
        expect((await list()).filter((tool) => tool.name === name)).toEqual([
          expect.objectContaining({ name, description }),
        ]);
        expect((await post(pluginHostActionPath(fixture.id, "disable"))).status).toBe(204);
        expect((await list()).some((tool) => tool.name === name)).toBe(false);
        expect(await call()).toMatchObject(unavailable);
      },
      { captureReplayMcp: true },
    );
  });

  it("S9: invalid input, throw and timeout return tool errors", () =>
    withHost(
      "0.1.0",
      [fixture],
      async (host) => {
        const { get, post } = host;
        const register = async (definition: unknown) =>
          (await post(route("register"), definition)).json();
        const toolName = (name: string) => `plugin_fixture_m1c_${name}`;
        expect(await register(toolDefinition)).toEqual({
          result: { exposedName: toolName("add_entry") },
        });
        const emptyInput = { type: "object" };
        expect(
          await register({
            name: "boom",
            description: "Throws",
            inputSchema: emptyInput,
            behavior: "throw",
            timeoutMs: 600_000,
          }),
        ).toEqual({ result: { exposedName: toolName("boom") } });
        expect(
          await register({
            name: "slow",
            description: "Exceeds its deadline",
            inputSchema: emptyInput,
            behavior: "hang",
            timeoutMs: 20,
          }),
        ).toEqual({ result: { exposedName: toolName("slow") } });

        const { threadId, endpoint, authorization } = await replayMcpConnection(host);
        const rpc = await mcpClient(endpoint, authorization);
        const call = (name: string, args = {}) =>
          rpc("tools/call", { name: toolName(name), arguments: args });
        const toolError = (text: RegExp) => ({
          result: {
            isError: true,
            content: [{ type: "text", text: expect.stringMatching(text) }],
          },
        });
        expect(await call("add_entry", { amount: "x" })).toMatchObject(
          toolError(/does not match .*inputSchema/),
        );
        const toolCalls = async () => (await get(route("tool-calls"))).json();
        expect(await toolCalls()).toEqual({ result: {} });
        expect(await call("boom")).toMatchObject(toolError(/handler failed/i));
        expect(await call("slow")).toMatchObject(toolError(/timed out/i));

        const args = { amount: 3 };
        expect(await call("add_entry", args)).toMatchObject({
          result: {
            content: [{ type: "text", text: JSON.stringify({ args, call: { threadId } }) }],
          },
        });
        expect(await toolCalls()).toEqual({ result: { add_entry: 1, boom: 1, slow: 1 } });
        expect((await get("/api/orchestration/shell")).status).toBe(200);

        for (const timeoutMs of [0, 600_001]) {
          expect(await register({ ...toolDefinition, name: "invalid_timeout", timeoutMs })).toEqual(
            {
              error: expect.stringContaining("timeoutMs"),
            },
          );
        }
      },
      { captureReplayMcp: true },
    ));

  it.fails("S10: openThread resolves true for a known thread", async () => {
    await expect(openPluginThread("fixture-thread")).resolves.toBe(true);
  });
});

// S11 runs on the delivery commit through baseline/checkUpstreamBaseline.ts.
