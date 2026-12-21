import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { catalogEntry, mcpCall } from "./McpFootprint.ts";
import { makeCallReader, summarizeMcp } from "./ThreadMcpInsights.ts";

it.effect("uses original byte counts and historical UTF-8 payloads only for this thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const readCalls = yield* makeCallReader;
    const calls = [
      {
        toolName: "name.changed",
        mcp: mcpCall("project.docs", "read", "\u00e9", "x".repeat(9000), true),
        output: "short",
      },
      { toolName: "project.docs.read", input: "\u00e9", output: "test" },
      { toolName: "mcp__project_docs__write", input: {}, output: "abcdef" },
      { toolName: "mcp__removed__check", input: {}, output: "secret" },
      { toolName: "local.execute", mcp: null },
      { toolName: "Bash" },
      { toolName: "other.read" },
    ];
    for (const [index, call] of calls.entries()) {
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${String(index)}, ${index === 6 ? "other" : "current"}, ${index + 1}, 'dynamic_tool', 'completed', '2026-01-01', ${JSON.stringify(call)})`;
    }
    const rows = yield* readCalls(ThreadId.make("current"));
    assert.notInclude(JSON.stringify(rows), "secret");
    const servers = summarizeMcp(
      [{ name: "project.docs", enabled: false }],
      [{ name: "offline" }],
      [catalogEntry("live", "connected", [{ name: "read", inputSchema: { type: "string" } }])],
      [...rows, ...rows],
    );
    assert.deepEqual(
      servers.map((server) => server.name),
      ["project.docs", "removed", "live", "offline"],
    );
    assert.deepInclude(servers[0], {
      enabled: false,
      calls: 3,
      errors: 1,
      inputBytes: 6,
      outputBytes: 9010,
      estimatedTokens: 2254,
    });
    assert.deepEqual(servers[0]!.tools, [
      {
        name: "read",
        calls: 2,
        errors: 1,
        inputBytes: 4,
        outputBytes: 9004,
        estimatedTokens: 2252,
      },
      { name: "write", calls: 1, errors: 0, inputBytes: 2, outputBytes: 6, estimatedTokens: 2 },
    ]);
    assert.deepInclude(servers[1], { enabled: null, calls: 1 });
    assert.deepInclude(servers[2], { status: "connected", calls: 0, toolCount: 1 });
    assert.deepInclude(servers[3], { status: "failed", discoveryError: "startup" });
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
