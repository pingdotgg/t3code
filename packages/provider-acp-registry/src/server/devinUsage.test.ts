// @effect-diagnostics nodeBuiltinImport:off -- create a temporary Devin session database fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { expect, it } from "@effect/vitest";
import { readDevinDatabase } from "./devinUsage.ts";

it("reads and deduplicates Devin assistant usage from the read-only session database", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devin-usage-"));
  const databasePath = NodePath.join(directory, "sessions.db");
  const database = new NodeSqlite.DatabaseSync(databasePath);
  try {
    database.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE message_nodes (
        row_id INTEGER PRIMARY KEY, session_id TEXT, chat_message TEXT, created_at INTEGER
      );
      INSERT INTO sessions VALUES ('session-a', 'adaptive');
    `);
    const insert = database.prepare("INSERT INTO message_nodes VALUES (?, ?, ?, ?)");
    const chatMessage = JSON.stringify({
      role: "assistant",
      metadata: {
        generation_model: "SWE-2 Max",
        metrics: {
          input_tokens: 100,
          output_tokens: 40,
          cache_read_tokens: 25,
          cache_creation_tokens: 10,
          request_id: "request-1",
        },
      },
    });
    insert.run(1, "session-a", chatMessage, 1_800_000_000);
    insert.run(2, "session-a", chatMessage, 1_800_000_001);
    const result = readDevinDatabase(databasePath, 0);
    expect(result.failed).toBe(false);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      provider: "devin",
      model: "SWE-2 Max",
      sessionId: "session-a",
      totals: {
        uncachedInputTokens: 65,
        cachedInputTokens: 25,
        cacheCreationTokens: 10,
        outputTokens: 40,
      },
    });
  } finally {
    database.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("skips Devin routing modes without a concrete model", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-devin-usage-"));
  const databasePath = NodePath.join(directory, "sessions.db");
  const database = new NodeSqlite.DatabaseSync(databasePath);
  try {
    database.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE message_nodes (
        row_id INTEGER PRIMARY KEY, session_id TEXT, chat_message TEXT, created_at INTEGER
      );
      INSERT INTO sessions VALUES ('session-a', 'adaptive');
      INSERT INTO message_nodes VALUES (
        1, 'session-a', '{"role":"assistant","metadata":{"metrics":{"input_tokens":10,"output_tokens":4}}}', 1800000000
      );
    `);
    expect(readDevinDatabase(databasePath, 0).records).toHaveLength(0);
  } finally {
    database.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
