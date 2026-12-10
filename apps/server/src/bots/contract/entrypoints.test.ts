// @effect-diagnostics nodeBuiltinImport:off -- Read both real databases without taking a writer connection.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { BotNotImplementedError, REFRESH_BOTS_MCP_TOOL } from "@t3tools/contracts";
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
    expect(called.result).toMatchObject({
      isError: true,
      content: [
        { type: "text", text: expect.stringContaining(BotNotImplementedError.stub.message) },
      ],
    });

    const commands = [
      { name: ["list"], args: [] },
      { name: ["run", "start"], args: ["--run", "fixture-run", "--json"] },
      { name: ["run", "finish"], args: ["--run", "fixture-run", "--summary", "Fixture"] },
      {
        name: ["emit"],
        args: ["example.topic", "{}", "--dedupe", "fixture", "--run", "fixture-run"],
      },
      { name: ["trigger"], args: ["fixture-bot", "--input", "Fixture", "--wait"] },
      { name: ["probe"], args: ["--timeout", "1"] },
    ];
    for (const { name, args } of commands) {
      expect(await cli("bot", ...name, "--help")).toContain(`refresh bot ${name.join(" ")}`);
      await expect(cli("bot", ...name, ...args)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(BotNotImplementedError.stub.message),
      });
    }
  });
});
