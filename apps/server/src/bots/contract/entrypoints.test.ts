// @effect-diagnostics nodeBuiltinImport:off -- Read both real databases without taking a writer connection.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { DEFAULT_TEXT_GENERATION_MODEL, REFRESH_BOTS_MCP_TOOL } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { mcpClient, withHost } from "../../plugins/host/host.testkit.ts";

import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthOrchestrationReadScope,
  CommandId,
  IsoDateTime,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type OrchestrationV2ThreadDetailSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { it as effectIt } from "@effect/vitest";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { BotId } from "@t3tools/contracts";

const botTables = [
  "bot_runs",
  "bot_schedules",
  "bot_thread_links",
  "bots",
  "desk_decisions",
  "topic_messages",
];

const tables = (db: NodeSqlite.DatabaseSync) =>
  db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map(({ name }) => name);

it("provisions an independent Bot database and exposes the CLI and MCP stubs on first boot", async () => {
  await withHost("0.1.0", [], async ({ stateDir, origin, cli, outsideMcpAuthorization }) => {
    using bots = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"), {
      readOnly: true,
    });
    using upstream = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"), {
      readOnly: true,
    });
    expect(tables(bots)).toEqual(botTables);
    expect(tables(upstream).filter((name) => botTables.includes(String(name)))).toEqual([]);

    const mcp = await mcpClient(new URL("/mcp", origin).href, await outsideMcpAuthorization());
    const listed = await mcp("tools/list");
    expect(listed.result?.tools?.map(({ name }) => name)).toContain(REFRESH_BOTS_MCP_TOOL);
    const called = await mcp("tools/call", {
      name: REFRESH_BOTS_MCP_TOOL,
      arguments: { action: "list" },
    });
    expect(called.result).toMatchObject({ structuredContent: { result: [] } });
    expect(await cli("bot", "list", "--help")).toContain("refresh bot list");
    expect(JSON.parse(await cli("bot", "list"))).toEqual([]);

    const runCommands = [
      { name: ["run", "start"], args: ["--run", "fixture-run", "--json"], missing: "Run" },
      {
        name: ["run", "finish"],
        args: ["--run", "fixture-run", "--summary", "Fixture"],
        missing: "Run",
      },
      { name: ["trigger"], args: ["fixture-bot", "--input", "Fixture", "--wait"], missing: "" },
    ];
    for (const { name, args, missing } of runCommands) {
      expect(await cli("bot", ...name, "--help")).toContain(`refresh bot ${name.join(" ")}`);
      const target = ["Bot", missing].filter(Boolean).join(" ");
      await expect(cli("bot", ...name, ...args)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(`The ${target} was not found.`),
      });
    }

    expect(await cli("bot", "emit", "--help")).toContain("refresh bot emit");
    {
      using writer = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      writer.exec(`
        INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
          credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
        VALUES ('fixture-bot', 'Fixture', '{}', 'fixture-project', '{}', '[]', '["example.topic"]',
          '{"kind":"manual"}', 'enabled', '{"kind":"user"}');
        INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
        VALUES ('fixture-run', 'fixture-bot', '{"kind":"manual","by":"user"}',
          '2026-12-09T00:00:00.000Z', 'running');
      `);
    }
    const emit = (payload: string) =>
      cli("bot", "emit", "example.topic", payload, "--dedupe", "fixture", "--run", "fixture-run");
    const receipt = JSON.parse(await emit('{"example":true}'));
    expect(receipt).toMatchObject({
      duplicate: false,
      message: {
        topic: "example.topic",
        source: { kind: "bot_run", botRunId: "fixture-run", botId: "fixture-bot" },
        dedupeKey: "fixture",
        payload: { example: true },
      },
    });
    expect(JSON.parse(await emit('{"example":false}'))).toEqual({
      ...receipt,
      duplicate: true,
    });
    expect(bots.prepare("SELECT id FROM topic_messages").all()).toEqual([
      { id: receipt.message.id },
    ]);
    expect(bots.prepare("SELECT output_count FROM bot_runs").get()).toEqual({ output_count: 1 });

    const startReceipt = {
      botRunId: "fixture-run",
      homeDir: "/fixture/bot",
      memoryFile: "/fixture/bot/MEMORY.md",
      templateDir: "/fixture/template",
      templateVersion: "fixture-version",
      credentialRefs: [],
      allowedTopics: ["example.topic"],
      input: null,
    };
    {
      using writer = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      writer
        .prepare("UPDATE bot_runs SET start_receipt_json = ? WHERE id = ?")
        .run(JSON.stringify(startReceipt), "fixture-run");
    }
    expect(JSON.parse(await cli("bot", "run", "start", "--run", "fixture-run", "--json"))).toEqual(
      startReceipt,
    );
    await cli("bot", "run", "finish", "--run", "fixture-run", "--summary", "Fixture");
    expect(bots.prepare("SELECT status, finish_summary FROM bot_runs").get()).toEqual({
      status: "running",
      finish_summary: "Fixture",
    });

    const inbox = JSON.parse(
      await cli(
        "bot",
        "emit",
        "refresh.inbox",
        JSON.stringify({
          title: "Fixture Inbox item",
          detail: "Details",
          basis: "Evidence",
          proposedAction: "Proceed",
        }),
      ),
    );
    const inboxList = await mcp("tools/call", {
      name: REFRESH_BOTS_MCP_TOOL,
      arguments: { action: "listInbox", state: "pending", page: { limit: 1 } },
    });
    expect(inboxList.result).toMatchObject({
      structuredContent: { result: [{ message: inbox.message, decision: null }] },
    });
  });
});

it("toggles a Schedule through WebSocket RPC and CLI with owner authorization", async () => {
  await withHost("0.1.0", [], async ({ stateDir, origin, home, cli, outsideMcpAuthorization }) => {
    const authLayer = EnvironmentAuth.layerRuntime.pipe(
      Layer.provide(ServerConfig.layerTest(home, NodePath.dirname(stateDir))),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );
    const protocol = (token: string) => {
      const url = new URL("/ws", origin);
      url.protocol = "ws:";
      url.searchParams.set(
        ORCHESTRATION_PROTOCOL_QUERY_PARAM,
        String(ORCHESTRATION_PROTOCOL_VERSION),
      );
      return RpcClient.layerProtocolSocket().pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(
          Socket.layerWebSocket(url.href, { headers: { authorization: `Bearer ${token}` } }).pipe(
            Layer.provide(NodeWS.layerWebSocketConstructor),
          ),
        ),
      );
    };
    await Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const owner = yield* auth.issueSession();
      const reader = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
      yield* Effect.gen(function* () {
        const rpc = yield* RpcClient.make(WsRpcGroup);
        const bot = yield* rpc[WS_METHODS.botsCreate]({
          from: { kind: "template", templateId: "probe" },
        });
        const [schedule] = bot.schedules;
        expect(schedule!.enabled).toBe(false);
        const input = { botId: bot.id, scheduleId: schedule!.id, enabled: true };
        const denied = yield* Effect.gen(function* () {
          const readOnly = yield* RpcClient.make(WsRpcGroup);
          return yield* Effect.flip(readOnly[WS_METHODS.botSchedulesSetEnabled](input));
        }).pipe(Effect.provide(protocol(reader.token)));
        expect(denied).toMatchObject({ _tag: "EnvironmentAuthorizationError" });

        const mcp = yield* Effect.promise(async () =>
          mcpClient(new URL("/mcp", origin).href, await outsideMcpAuthorization()),
        );
        const readOnlyReply = yield* Effect.promise(() =>
          mcp("tools/call", {
            name: REFRESH_BOTS_MCP_TOOL,
            arguments: { action: "setScheduleEnabled", ...input },
          }),
        );
        expect(readOnlyReply.result).toMatchObject({ isError: true });
        expect(yield* rpc[WS_METHODS.botsList]({})).toMatchObject([
          { schedules: [{ enabled: false }] },
        ]);

        yield* rpc[WS_METHODS.botSchedulesSetEnabled](input);
        expect(yield* rpc[WS_METHODS.botsList]({})).toMatchObject([
          { schedules: [{ enabled: true, nextDueAt: null }] },
        ]);
        yield* Effect.promise(() => cli("bot", "schedule", "disable", bot.id, schedule!.id));
        expect(yield* rpc[WS_METHODS.botsList]({})).toMatchObject([
          { schedules: [{ enabled: false }] },
        ]);
        yield* Effect.promise(() => cli("bot", "schedule", "enable", bot.id, schedule!.id));
        expect(yield* rpc[WS_METHODS.botsList]({})).toMatchObject([
          { schedules: [{ enabled: true }] },
        ]);
      }).pipe(Effect.provide(protocol(owner.token)));
    }).pipe(Effect.provide(authLayer), Effect.scoped, Effect.runPromise);
  });
});

it("S13 reads activity through MCP and S17 exits 1 when a Probe Run is already active", async () => {
  await withHost("0.1.0", [], async ({ stateDir, origin, cli, outsideMcpAuthorization }) => {
    const mcp = await mcpClient(new URL("/mcp", origin).href, await outsideMcpAuthorization());
    const payload = { summary: "Read a label", basis: "Fixture" };
    await cli("bot", "emit", "refresh.activity", JSON.stringify(payload), "--dedupe", "activity");
    const listed = await mcp("tools/call", {
      name: REFRESH_BOTS_MCP_TOOL,
      arguments: { action: "listActivity", filter: { sourceKind: "user" }, page: { limit: 1 } },
    });
    expect(listed.result).toMatchObject({
      structuredContent: { result: [{ message: { payload }, undone: null }] },
    });

    {
      using writer = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      writer
        .prepare(`
          INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
            credential_refs_json, allowed_topics_json, source_json, status, created_by_json)
          VALUES ('probe-fixture', 'Probe', '{"shape":"blob","color":"orange","eyes":"dot"}',
            'probe-project', ?, '[]', '["refresh.activity","refresh.inbox"]',
            '{"kind":"template","templateId":"probe"}', 'disabled', '{"kind":"user"}')
        `)
        .run(JSON.stringify({ instanceId: "codex", model: DEFAULT_TEXT_GENERATION_MODEL }));
      writer.exec(`
        INSERT INTO bot_runs (id, bot_id, trigger_json, started_at, status)
        VALUES ('probe-run', 'probe-fixture', '{"kind":"manual","by":"user"}',
          '2026-12-09T00:00:00.000Z', 'running');
      `);
    }
    expect(await cli("bot", "probe", "--help")).toContain("refresh bot probe");
    await expect(cli("bot", "probe", "--timeout", "1")).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining("FAIL Run succeeded"),
      stderr: expect.stringContaining("Probe failed: Run succeeded."),
    });
  });
});

type ReplayConnection = { readonly endpoint: string; readonly authorization: string };
type ReplayGate = ReplayConnection & { readonly release: () => void };
const decodeToolReply = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({
      result: Schema.Struct({
        isError: Schema.Boolean,
        content: Schema.Array(Schema.Unknown),
        structuredContent: Schema.optionalKey(
          Schema.Struct({
            threadId: Schema.optionalKey(ThreadId),
            runId: Schema.optionalKey(Schema.NullOr(Schema.String)),
            status: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    }),
    Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
  ]),
);

effectIt.live("S20/S21 enforce Bot delegation through native threads, MCP and user RPCs", () =>
  Effect.gen(function* () {
    const gates = {
      bot: Promise.withResolvers<ReplayGate>(),
      worker: Promise.withResolvers<ReplayGate>(),
      ordinary: Promise.withResolvers<ReplayGate>(),
    };
    const gateServer = NodeHttp.createServer(async (request, response) => {
      const gate =
        request.url === "/bot"
          ? gates.bot
          : request.url === "/worker"
            ? gates.worker
            : gates.ordinary;
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) body += chunk;
      gate.resolve({ ...(JSON.parse(body) as ReplayConnection), release: () => response.end() });
    });
    yield* Effect.acquireRelease(
      Effect.promise(
        () => new Promise<void>((resolve) => gateServer.listen(0, "127.0.0.1", resolve)),
      ),
      () =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              gateServer.closeAllConnections();
              gateServer.close(() => resolve());
            }),
        ),
    );
    const address = gateServer.address();
    if (address === null || typeof address === "string") throw new Error("Missing replay gate.");
    const gatePrompt = (key: keyof typeof gates) =>
      `DD785_GATE http://127.0.0.1:${address.port}/${key}`;

    const host = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const started = Promise.withResolvers<Parameters<Parameters<typeof withHost>[2]>[0]>();
        const stop = Promise.withResolvers<void>();
        const exited = withHost(
          "0.1.0",
          [],
          (host) => {
            started.resolve(host);
            return stop.promise;
          },
          { replayAgent: new URL("../guard/replay-thread.mjs", import.meta.url) },
        );
        return {
          ready: Promise.race([started.promise, exited.then(() => started.promise)]),
          close: () => {
            stop.resolve();
            return exited;
          },
        };
      }),
      ({ close }) => Effect.promise(close),
    );
    const { stateDir, origin, home, post, get } = yield* Effect.promise(() => host.ready);
    const projectId = ProjectId.make("dd785-project");
    const botId = BotId.make("dd785-bot");
    const selection = {
      instanceId: ProviderInstanceId.make("pluginReplay"),
      model: "plugin-turn",
    };
    const project = yield* Effect.promise(() =>
      post("/api/projects/mutate", {
        type: "project.create",
        commandId: "dd785:create-project",
        projectId,
        title: "Fixture project",
        workspaceRoot: home,
      }),
    );
    expect(project.status).toBe(200);
    const token = yield* EnvironmentAuth.EnvironmentAuth.pipe(
      Effect.flatMap((auth) => auth.issueSession()),
      Effect.map((session) => session.token),
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layerTest(home, NodePath.dirname(stateDir))),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    const ws = new URL("/ws", origin);
    ws.protocol = "ws:";
    ws.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
    const socketLayer = Socket.layerWebSocket(ws.href, {
      headers: { authorization: `Bearer ${token}` },
    }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor));
    const read = async (id: ThreadId) => {
      const response = await get(`/api/orchestration/threads/${encodeURIComponent(id)}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as OrchestrationV2ThreadDetailSnapshot).projection;
    };
    const connect = async (gate: Promise<ReplayGate>) => {
      const { endpoint, authorization } = await gate;
      const rpc = await mcpClient(endpoint, authorization);
      return async (name: string, args: Record<string, unknown>) => {
        const reply = decodeToolReply(await rpc("tools/call", { name, arguments: args }));
        if ("error" in reply) throw new Error(reply.error.message);
        return reply.result;
      };
    };

    yield* Effect.gen(function* () {
      const user = yield* RpcClient.make(WsRpcGroup);
      const launchUser = (id: string, title: string, prompt?: string) =>
        user[ORCHESTRATION_V2_WS_METHODS.launchThread]({
          commandId: CommandId.make(`dd785:${id}`),
          threadId: ThreadId.make(id),
          projectId,
          title,
          modelSelection: selection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          ...(prompt === undefined ? {} : { initialMessage: { text: prompt, attachments: [] } }),
        });

      const { threadId: botThread } = yield* launchUser(
        "dd785-bot-conversation",
        "Fixture Bot",
        gatePrompt("bot"),
      );
      const { threadId: personal } = yield* launchUser("dd785-personal", "Personal notes");
      using bots = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "..", "bots.sqlite"));
      bots
        .prepare(`
            INSERT INTO bots (id, name, avatar_json, home_project_id, conversation_thread_id,
              model_selection_json, credential_refs_json, allowed_topics_json, source_json, status,
              created_by_json)
            VALUES (?, 'Fixture Bot', '{"shape":"blob","color":"blue","eyes":"dot"}', ?, ?, ?,
              '[]', '[]', '{"kind":"manual"}', 'enabled', '{"kind":"user"}')
          `)
        .run(botId, projectId, botThread, JSON.stringify(selection));
      bots
        .prepare(`
            INSERT INTO bot_thread_links (bot_id, thread_id, relation, at)
            VALUES (?, ?, 'conversation', '2026-12-09T00:00:00.000Z')
          `)
        .run(botId, botThread);
      const readLink = bots.prepare(
        "SELECT relation FROM bot_thread_links WHERE bot_id = ? AND thread_id = ?",
      );
      const botMcp = yield* Effect.promise(() => connect(gates.bot.promise));
      const call = (name: string, args: Record<string, unknown>) =>
        Effect.promise(() => botMcp(name, args));
      const launchParams = {
        projectId,
        title: "Bot's worker",
        clientRequestId: "dd785-worker",
      };
      const launched = yield* call("t3_thread_launch", launchParams);
      const worker = ThreadId.make(String(launched.structuredContent?.threadId));
      expect(launched.isError).toBe(false);
      expect(readLink.get(botId, worker)).toEqual({ relation: "launched" });
      expect((yield* call("t3_thread_launch", launchParams)).structuredContent).toMatchObject({
        threadId: worker,
      });
      expect(
        bots
          .prepare("SELECT COUNT(*) AS count FROM bot_thread_links WHERE relation = 'launched'")
          .get(),
      ).toEqual({ count: 1 });

      for (const [name, args] of [
        ["t3_thread_send", { threadId: personal, message: "Refuse this write." }],
        ["t3_thread_interrupt", { threadId: personal, stop: true }],
        ["t3_thread_organize", { threadId: personal, action: "settle" }],
      ] as const) {
        const denied = yield* call(name, args);
        expect(denied.isError).toBe(true);
        expect(JSON.stringify(denied.content)).toContain("BotThreadNotLinkedError");
      }
      const untouched = yield* Effect.promise(() => read(personal));
      expect(untouched.messages).toEqual([]);
      expect(untouched.thread.settledAt).toBeNull();

      const sent = yield* call("t3_thread_send", {
        threadId: worker,
        message: gatePrompt("worker"),
      });
      expect(sent.isError).toBe(false);
      yield* Effect.promise(() => gates.worker.promise);
      for (const action of ["archive", "unarchive"]) {
        expect((yield* call("t3_thread_organize", { threadId: worker, action })).isError).toBe(
          true,
        );
      }
      yield* Effect.promise(() =>
        expect(
          botMcp("t3_thread_organize", { threadId: worker, action: "delete" }),
        ).rejects.toThrow("Invalid parameters"),
      );
      const busy = yield* call("t3_thread_organize", { threadId: worker, action: "settle" });
      expect(JSON.stringify(busy.content)).toContain("BotThreadRunningError");
      const running = yield* Effect.promise(() => read(worker));
      expect(running.runs.at(-1)?.status).toBe("running");
      expect(running.thread).toMatchObject({
        settledAt: null,
        archivedAt: null,
        deletedAt: null,
      });
      expect(running.messages[0]).toMatchObject({
        createdBy: "agent",
        senderThreadId: botThread,
        text: gatePrompt("worker"),
      });

      expect((yield* call("t3_thread_interrupt", { threadId: worker, stop: true })).isError).toBe(
        false,
      );
      const stopped = yield* call("t3_thread_wait", {
        threadId: worker,
        runId: sent.structuredContent?.runId,
      });
      expect(stopped.structuredContent?.status).toBe("interrupted");
      expect((yield* Effect.promise(() => read(worker))).thread.settledAt).toBeNull();

      const completed = yield* call("t3_thread_send", {
        threadId: worker,
        message: "Finish the fixture work.",
      });
      expect(completed.isError).toBe(false);
      expect(
        (yield* call("t3_thread_wait", {
          threadId: worker,
          runId: completed.structuredContent?.runId,
        })).structuredContent?.status,
      ).toBe("completed");
      expect(
        (yield* call("t3_thread_organize", { threadId: worker, action: "settle" })).isError,
      ).toBe(false);
      const settled = yield* Effect.promise(() => read(worker));
      expect(settled.thread).toMatchObject({
        settledOverride: "settled",
        archivedAt: null,
        deletedAt: null,
      });
      const settledAt = IsoDateTime.make(String(settled.thread.settledAt));
      expect(
        yield* user[WS_METHODS.botThreadAttribution]({
          kind: "settlement",
          threadId: worker,
          settledAt,
        }),
      ).toMatchObject({ name: "Fixture Bot" });
      expect(
        yield* user[WS_METHODS.botThreadAttribution]({ kind: "sender", threadId: botThread }),
      ).toMatchObject({ name: "Fixture Bot" });
      yield* user[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.unsettle",
        commandId: CommandId.make("dd785:restore-worker"),
        threadId: worker,
        reason: "user",
      });
      const restored = yield* Effect.promise(() => read(worker));
      expect(restored.thread).toMatchObject({
        settledOverride: "active",
        settledAt: null,
        deletedAt: null,
      });
      expect(restored.messages).toEqual(settled.messages);
      expect(readLink.get(botId, worker)).toEqual({ relation: "launched" });

      yield* launchUser("dd785-ordinary", "Ordinary caller", gatePrompt("ordinary"));
      const ordinaryMcp = yield* Effect.promise(() => connect(gates.ordinary.promise));
      const ordinaryCall = (name: string, args: Record<string, unknown>) =>
        Effect.promise(() => ordinaryMcp(name, args));
      const ordinaryLaunch = yield* ordinaryCall("t3_thread_launch", {
        projectId,
        title: "Ordinary thread",
      });
      expect(ordinaryLaunch.isError).toBe(false);
      expect(
        readLink.get(botId, ordinaryLaunch.structuredContent?.threadId as string),
      ).toBeUndefined();
      expect(
        (yield* ordinaryCall("t3_thread_organize", { threadId: personal, action: "archive" }))
          .isError,
      ).toBe(false);
      expect((yield* Effect.promise(() => read(personal))).thread.archivedAt).not.toBeNull();
      expect(
        (yield* ordinaryCall("t3_thread_organize", {
          threadId: personal,
          action: "unarchive",
        })).isError,
      ).toBe(false);
      const ordinarySend = yield* ordinaryCall("t3_thread_send", {
        threadId: personal,
        message: "Ordinary message.",
      });
      expect(ordinarySend.isError).toBe(false);
      yield* ordinaryCall("t3_thread_wait", {
        threadId: personal,
        runId: ordinarySend.structuredContent?.runId,
      });
      expect(
        (yield* ordinaryCall("t3_thread_organize", { threadId: personal, action: "settle" }))
          .isError,
      ).toBe(false);
      expect((yield* Effect.promise(() => read(personal))).thread.settledOverride).toBe("settled");

      expect(yield* user[WS_METHODS.botsHandTo]({ botId, threadId: personal })).toMatchObject({
        relation: "handed_to",
      });
      expect(readLink.get(botId, personal)).toEqual({ relation: "handed_to" });
      yield* Effect.promise(async () => {
        (await gates.bot.promise).release();
        (await gates.ordinary.promise).release();
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide(socketLayer),
          Layer.provide(RpcSerialization.layerJson),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);
