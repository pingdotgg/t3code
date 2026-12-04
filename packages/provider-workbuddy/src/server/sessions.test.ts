// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  discoverWorkBuddyTranscriptFiles,
  extractWorkBuddyScannerMessage,
  extractWorkBuddySessionMeta,
  isWorkBuddyRetainedRecord,
  listWorkBuddySessions,
  parseWorkBuddyTranscriptContent,
  readSqliteWorkBuddySessions,
  readWorkBuddySessionTranscript,
  readWorkBuddyThreadNames,
  stripWorkBuddyInjectedBlocks,
} from "./sessions.ts";

describe("WorkBuddy sessions", () => {
  it("parses CLI-style and Desktop-style JSONL transcripts", () => {
    const cliContent = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "sess-cli",
        cwd: "/repo/app",
        aiTitle: "Fix stream parser",
        timestamp: "2026-11-26T10:00:00.000Z",
        message: { role: "user", content: "Find the bug" },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        sessionId: "sess-cli",
        timestamp: "2026-11-26T10:00:05.000Z",
        message: {
          role: "assistant",
          model: "deepseek-v4.1",
          content: [
            { type: "thinking", thinking: "Inspecting stream loop" },
            { type: "text", text: "Found it in protocol.ts" },
          ],
        },
      }),
    ].join("\n");

    const cli = parseWorkBuddyTranscriptContent(cliContent, "sess-fallback");
    expect(cli.sessionId).toBe("sess-cli");
    expect(cli.cwd).toBe("/repo/app");
    expect(cli.title).toBe("Fix stream parser");
    expect(cli.model).toBe("deepseek-v4.1");
    expect(cli.messages).toHaveLength(2);
    expect(cli.messages[1]?.thinking).toBe("Inspecting stream loop");
    expect(cli.messages[1]?.text).toBe("Found it in protocol.ts");
    expect(cli.userMessageIds).toEqual(["u1"]);

    const desktopContent = [
      JSON.stringify({
        type: "session-meta",
        id: "sess-desktop",
        cwd: "/repo/desktop",
        customTitle: "Renamed Desktop Chat",
        model: "glm-5",
      }),
      JSON.stringify({
        type: "message",
        id: "m1",
        role: "user",
        timestamp: 1_764_150_000_000,
        content: [{ type: "input_text", text: "Hello desktop" }],
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        role: "assistant",
        timestamp: 1_764_150_002_000,
        providerData: { model: "claude-sonnet-4-6" },
        content: [{ type: "output_text", text: "Hello from WorkBuddy" }],
      }),
    ].join("\n");

    const desktop = parseWorkBuddyTranscriptContent(desktopContent, "sess-fallback");
    expect(desktop.sessionId).toBe("sess-desktop");
    expect(desktop.cwd).toBe("/repo/desktop");
    expect(desktop.title).toBe("Renamed Desktop Chat");
    expect(desktop.model).toBe("claude-sonnet-4-6");
    expect(desktop.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Hello desktop"],
      ["assistant", "Hello from WorkBuddy"],
    ]);
  });

  it.effect("reads active sessions from workbuddy.db and merges with JSONL discovery", () =>
    Effect.gen(function* () {
      const configDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-wb-sessions-"));
      try {
        const db = new NodeSqlite.DatabaseSync(NodePath.join(configDir, "workbuddy.db"));
        db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          cwd TEXT NOT NULL,
          title TEXT,
          custom_title TEXT,
          created_at INTEGER,
          updated_at INTEGER,
          last_activity_at INTEGER,
          deleted_at INTEGER
        );
      `);
        db.prepare(
          `INSERT INTO sessions (id, cwd, title, custom_title, created_at, updated_at, last_activity_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run("s-active", "/repo/a", "DB Title", "Custom DB Title", 1000, 2000, 3000, null);
        db.prepare(
          `INSERT INTO sessions (id, cwd, title, custom_title, created_at, updated_at, last_activity_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run("s-deleted", "/repo/a", "Deleted", null, 1000, 2000, 3000, 4000);
        db.close();

        const sqliteRows = readSqliteWorkBuddySessions(configDir);
        expect(sqliteRows.map((row) => row.sessionId)).toEqual(["s-active"]);
        expect(sqliteRows[0]?.title).toBe("Custom DB Title");

        const projectDir = NodePath.join(configDir, "projects", "repo-a");
        NodeFS.mkdirSync(projectDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(projectDir, "s-active.jsonl"),
          `${JSON.stringify({
            type: "user",
            sessionId: "s-active",
            cwd: "/repo/a",
            message: { role: "user", content: "Hi" },
          })}\n`,
        );
        NodeFS.writeFileSync(
          NodePath.join(configDir, "projects", "s-jsonl-only.jsonl"),
          `${JSON.stringify({
            type: "session-meta",
            id: "s-jsonl-only",
            cwd: "/repo/b",
            title: "JSONL Only",
            model: "deepseek-v4.1",
          })}\n`,
        );

        const discovered = yield* discoverWorkBuddyTranscriptFiles(configDir);
        expect(discovered.map((f) => f.sessionId).toSorted()).toEqual(["s-active", "s-jsonl-only"]);

        const listed = yield* listWorkBuddySessions(configDir);
        expect(listed.map((s) => s.sessionId).toSorted()).toEqual(["s-active", "s-jsonl-only"]);

        const transcript = yield* readWorkBuddySessionTranscript(configDir, "s-active");
        expect(transcript?.sessionId).toBe("s-active");
        expect(transcript?.messages[0]?.text).toBe("Hi");

        const names = readWorkBuddyThreadNames(configDir);
        expect(names.get("s-active")).toBe("Custom DB Title");
        expect(names.has("s-deleted")).toBe(false);
      } finally {
        NodeFS.rmSync(configDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("extracts scanner metadata, strips injected blocks, and retains WorkBuddy records", () => {
    expect(
      stripWorkBuddyInjectedBlocks(
        "<system-reminder>hidden</system-reminder>\n<task-notification>x</task-notification>\nReal prompt",
      ),
    ).toBe("Real prompt");

    const meta = extractWorkBuddySessionMeta(
      [
        { type: "session-meta", id: "wb-1", model: "glm-5.4" },
        {
          type: "message",
          role: "user",
          title: "Session Title",
          providerData: { model: "deepseek-v4.1" },
        },
      ],
      "fallback",
    );
    expect(meta).toEqual({ sessionId: "wb-1", title: "Session Title", model: "deepseek-v4.1" });

    expect(
      isWorkBuddyRetainedRecord(
        { type: "message", role: "user", content: "hi" },
        {
          isHiddenClaude: false,
          hasClaudeVisibleText: false,
          extractText: (c) => (typeof c === "string" ? c : ""),
          hasCwd: false,
        },
      ),
    ).toBe(true);

    expect(
      extractWorkBuddyScannerMessage(
        { type: "message", role: "assistant", content: "hello", model: "glm-5.4" },
        {
          isHiddenClaude: false,
          claudeVisibleText: () => ({ text: "", titleText: "" }),
          extractText: (c) => (typeof c === "string" ? c : ""),
        },
      ),
    ).toEqual({ role: "assistant", text: "hello", model: "glm-5.4" });
  });
});
