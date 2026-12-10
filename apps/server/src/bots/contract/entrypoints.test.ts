// @effect-diagnostics nodeBuiltinImport:off -- Read both real databases without taking a writer connection.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { DEFAULT_TEXT_GENERATION_MODEL, REFRESH_BOTS_MCP_TOOL } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { mcpClient, withHost } from "../../plugins/host/host.testkit.ts";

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
