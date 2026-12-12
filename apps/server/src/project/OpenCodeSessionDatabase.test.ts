// @effect-diagnostics nodeBuiltinImport:off - fixture databases are created with the native sqlite driver on real temp files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { readOpenCodeSessions } from "./OpenCodeSessionDatabase.ts";

const tempDirs: string[] = [];
const makeDatabase = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-opencode-"));
  tempDirs.push(directory);
  const file = NodePath.join(directory, "opencode.db");
  return { file, db: new NodeSqlite.DatabaseSync(file) };
};

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("readOpenCodeSessions", () => {
  it("reads V2 session_message rows without touching the database", () => {
    const { file, db } = makeDatabase();
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL,
        directory TEXT NOT NULL, title TEXT, model TEXT,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
        seq INTEGER NOT NULL, time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        type TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (message_id, ordinal)
      );
      INSERT INTO session_v2 VALUES (
        'ses_v2', 'project_1', 'test-session', '/workspace', 'V2 session',
        '{"providerID":"openai","id":"gpt-6"}', 1794900000000, 1794900300000
      );
      INSERT INTO session_message VALUES
        ('msg1', 'ses_v2', 'user', 1, 1794900000000, 1794900000000, '{}'),
        ('msg2', 'ses_v2', 'assistant', 2, 1794900300000, 1794900300000, '{}');
      INSERT INTO session_part VALUES
        ('msg1', 'ses_v2', 0, 'text', '{"text":"Hello"}'),
        ('msg2', 'ses_v2', 0, 'text', '{"text":"Hi there"}');
    `);
    db.close();

    const result = readOpenCodeSessions(file);
    expect(result.truncated).toBe(false);
    expect(result.sessions).toMatchObject([
      {
        providerSessionId: "ses_v2",
        directory: "/workspace",
        title: "V2 session",
        model: "openai/gpt-6",
        messages: [
          { role: "user", text: "Hello" },
          { role: "assistant", text: "Hi there" },
        ],
        omittedMessageCount: 0,
      },
    ]);
    expect(result.sessions[0]?.revision).toBe(readOpenCodeSessions(file).sessions[0]?.revision);
  });

  it("reads legacy V1 message and text-part rows", () => {
    const { file, db } = makeDatabase();
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, sessionID TEXT, data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT
      );
      INSERT INTO session VALUES ('ses_v1', '/legacy', 'V1 session', NULL, 1794900000000, 1794900300000);
      INSERT INTO message VALUES ('m1', 'ses_v1', '{"role":"user"}');
      INSERT INTO part VALUES ('p1', 'm1', 'ses_v1', '{"type":"text","text":"Legacy hello"}');
    `);
    db.close();

    expect(readOpenCodeSessions(file).sessions).toMatchObject([
      {
        providerSessionId: "ses_v1",
        directory: "/legacy",
        messages: [{ role: "user", text: "Legacy hello" }],
      },
    ]);
  });

  it("extracts V1 role and time after large message metadata", () => {
    const { file, db } = makeDatabase();
    const padding = "x".repeat(700_000);
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT, data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT
      );
      INSERT INTO session VALUES ('ses_v1_large', '/legacy', 'Large metadata', NULL, 1794900000000, 1794900300000);
    `);
    db.prepare("INSERT INTO message VALUES ('m1', 'ses_v1_large', ?)").run(
      JSON.stringify({ padding, role: "user", time: { created: 1794900000000 } }),
    );
    db.exec(
      `INSERT INTO part VALUES ('p1', 'm1', 'ses_v1_large', '{"type":"text","text":"Readable"}')`,
    );
    db.close();

    expect(readOpenCodeSessions(file).sessions[0]?.messages).toMatchObject([
      {
        role: "user",
        text: "Readable",
        createdAt: "2026-11-17T07:20:00.000Z",
      },
    ]);
  });

  it("extracts bounded V2 inline content after large message metadata", () => {
    const { file, db } = makeDatabase();
    const padding = "x".repeat(700_000);
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, data TEXT
      );
      INSERT INTO session_v2 VALUES ('ses_v2_large', '/workspace', 'Large metadata', NULL, 1794900000000, 1794900300000);
    `);
    db.prepare(
      "INSERT INTO session_message VALUES ('m1', 'ses_v2_large', 'user', 1, 1794900000000, ?)",
    ).run(
      JSON.stringify({
        padding,
        content: [
          { type: "tool", text: "Hidden tool output" },
          { type: "text", text: "Readable" },
        ],
      }),
    );
    db.close();

    expect(readOpenCodeSessions(file).sessions[0]?.messages).toMatchObject([
      {
        role: "user",
        text: "Readable",
        createdAt: "2026-11-17T07:20:00.000Z",
      },
    ]);
  });

  it("prefers V2 and safely ignores an unrelated database", () => {
    const { file, db } = makeDatabase();
    db.exec("CREATE TABLE unrelated (id TEXT)");
    db.close();
    expect(readOpenCodeSessions(file)).toEqual({ sessions: [], truncated: false });
  });

  it("reports messages omitted by the per-session history cap", () => {
    const { file, db } = makeDatabase();
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT, data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT
      );
      INSERT INTO session VALUES ('ses_v1_many', '/legacy', 'Many messages', NULL, 1794900000000, 1794900300000);
    `);
    const insertMessage = db.prepare("INSERT INTO message VALUES (?, 'ses_v1_many', ?)");
    const insertPart = db.prepare("INSERT INTO part VALUES (?, ?, 'ses_v1_many', ?)");
    for (let index = 0; index < 1_000; index += 1) {
      const id = `m${index}`;
      const role = index === 0 ? "user" : "assistant";
      insertMessage.run(id, JSON.stringify({ role }));
      insertPart.run(`p${index}`, id, JSON.stringify({ type: "text", text: `Message ${index}` }));
    }
    db.close();

    const session = readOpenCodeSessions(file).sessions[0];
    expect(session?.messages).toHaveLength(200);
    expect(session?.messages[0]).toMatchObject({ role: "user", text: "Message 0" });
    expect(session?.omittedMessageCount).toBe(800);
  });

  it("reports when discovery reaches the session cap", () => {
    const { file, db } = makeDatabase();
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, data TEXT
      );
      INSERT INTO session_v2 VALUES
        ${Array.from(
          { length: 1_001 },
          (_, index) =>
            `('ses_${index}', '/workspace', 'Session ${index}', NULL, 1794900000000, ${index})`,
        ).join(",\n")};
    `);
    db.close();

    const result = readOpenCodeSessions(file);
    expect(result.sessions).toHaveLength(1_000);
    expect(result.truncated).toBe(true);
  });

  it("reads a consistent revision when new messages are committed to the WAL", () => {
    const { file, db } = makeDatabase();
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, data TEXT
      );
      CREATE TABLE session_part (
        message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT
      );
      INSERT INTO session_v2 VALUES ('ses_wal', '/workspace', 'WAL session', NULL, 1794900000000, 1794900000000);
      INSERT INTO session_message VALUES ('m1', 'ses_wal', 'user', 1, 1794900000000, '{}');
      INSERT INTO session_part VALUES ('m1', 'ses_wal', 0, 'text', '{"text":"First"}');
    `);

    const initial = readOpenCodeSessions(file).sessions[0];
    db.exec(`
      INSERT INTO session_message VALUES ('m2', 'ses_wal', 'assistant', 2, 1794900300000, '{}');
      INSERT INTO session_part VALUES ('m2', 'ses_wal', 0, 'text', '{"text":"Second"}');
      UPDATE session_v2 SET time_updated = 1794900300000 WHERE id = 'ses_wal';
    `);
    const updated = readOpenCodeSessions(file).sessions[0];
    db.close();

    expect(initial?.messages).toHaveLength(1);
    expect(updated?.messages).toHaveLength(2);
    expect(updated?.revision).not.toBe(initial?.revision);
  });

  it("falls back to V1 when V2 tables exist with an unsupported schema, but not when V2 is valid and empty", () => {
    const unsupported = makeDatabase();
    unsupported.db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, data TEXT
      );
      CREATE TABLE session (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT, data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT
      );
      INSERT INTO session VALUES ('ses_v1_fallback', '/legacy', 'Fallback', NULL, 1794900000000, 1794900300000);
      INSERT INTO message VALUES ('m1', 'ses_v1_fallback', '{"role":"user"}');
      INSERT INTO part VALUES ('p1', 'm1', 'ses_v1_fallback', '{"type":"text","text":"From V1"}');
    `);
    unsupported.db.close();

    expect(readOpenCodeSessions(unsupported.file).sessions).toMatchObject([
      { providerSessionId: "ses_v1_fallback", messages: [{ role: "user", text: "From V1" }] },
    ]);

    const emptyV2 = makeDatabase();
    emptyV2.db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, data TEXT
      );
      CREATE TABLE session (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT, data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT
      );
      INSERT INTO session VALUES ('ses_v1_ignored', '/legacy', 'Ignored', NULL, 1794900000000, 1794900300000);
      INSERT INTO message VALUES ('m1', 'ses_v1_ignored', '{"role":"user"}');
      INSERT INTO part VALUES ('p1', 'm1', 'ses_v1_ignored', '{"type":"text","text":"Should not read"}');
    `);
    emptyV2.db.close();

    expect(readOpenCodeSessions(emptyV2.file)).toEqual({ sessions: [], truncated: false });
  });

  it("keeps the earliest V1 user message even when the session starts with an assistant row", () => {
    const { file, db } = makeDatabase();
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT, data TEXT
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT
      );
      INSERT INTO session VALUES ('ses_v1_asst_first', '/legacy', 'Assistant first', NULL, 1794900000000, 1794900300000);
    `);
    const insertMessage = db.prepare("INSERT INTO message VALUES (?, 'ses_v1_asst_first', ?)");
    const insertPart = db.prepare("INSERT INTO part VALUES (?, ?, 'ses_v1_asst_first', ?)");
    insertMessage.run("m0", JSON.stringify({ role: "assistant" }));
    insertPart.run("p0", "m0", JSON.stringify({ type: "text", text: "Greeting" }));
    insertMessage.run("m1", JSON.stringify({ role: "user" }));
    insertPart.run("p1", "m1", JSON.stringify({ type: "text", text: "Earliest user prompt" }));
    for (let index = 2; index < 210; index += 1) {
      const id = `m${index}`;
      insertMessage.run(id, JSON.stringify({ role: "assistant" }));
      insertPart.run(`p${index}`, id, JSON.stringify({ type: "text", text: `Reply ${index}` }));
    }
    db.close();

    const session = readOpenCodeSessions(file).sessions[0];
    expect(session?.messages).toHaveLength(200);
    expect(session?.messages[0]).toMatchObject({ role: "user", text: "Earliest user prompt" });
    expect(session?.messages.filter((m) => m.text === "Earliest user prompt")).toHaveLength(1);
  });

  it("trims leading newlines before limiting text, preserves surrogate pairs, and skips blank session IDs", () => {
    const { file, db } = makeDatabase();
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT,
        time_created INTEGER, time_updated INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, data TEXT
      );
      INSERT INTO session_v2 VALUES
        ('', '/workspace', 'Blank id', NULL, 1794900000000, 1794900300000),
        ('ses_text', '/workspace', 'Text limits', NULL, 1794900000000, 1794900300000);
    `);
    const insertMessage = db.prepare(
      "INSERT INTO session_message VALUES (?, ?, 'user', ?, 1794900000000, ?)",
    );
    insertMessage.run("m_blank", "", 1, JSON.stringify({ content: "Should skip" }));
    insertMessage.run(
      "m_newlines",
      "ses_text",
      1,
      JSON.stringify({ content: `${"\n".repeat(100_005)}Hello` }),
    );
    insertMessage.run(
      "m_emoji",
      "ses_text",
      2,
      JSON.stringify({ content: `${"a".repeat(99_999)}😀` }),
    );
    db.close();

    const { sessions } = readOpenCodeSessions(file);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.providerSessionId).toBe("ses_text");
    expect(sessions[0]?.messages[0]?.text).toBe("Hello");
    expect(sessions[0]?.messages[1]?.text).toBe("a".repeat(99_999));
  });
});
