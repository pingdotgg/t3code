import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { scanSessions } from "./sessionFiles.ts";

it.live("imports only conversation text from bounded JSONL and read-only SQLite stores", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ak-import-" }));
    expect(yield* Effect.promise(() => scanSessions(home))).toEqual([]);
    const cwd = path.join(home, "atlas");
    const write = (file: string, rows: readonly unknown[]) =>
      Effect.gen(function* () {
        const target = path.join(home, file);
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFileString(
          target,
          rows.map((row) => JSON.stringify(row)).join("\n{invalid\n"),
        );
      });
    yield* write(".claude/projects/atlas/demo.jsonl", [
      { cwd, type: "user", sessionId: "demo", message: { role: "user", content: "Fix search" } },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Fixed" }] },
      },
    ]);
    yield* write(".codex/sessions/2025/10/10/rollout.jsonl", [
      { type: "session_meta", payload: { cwd, id: "codex-1" } },
      { type: "event_msg", payload: { type: "user_message", message: "Review help" } },
      { type: "response_item", payload: { type: "function_call_output", output: "private" } },
    ]);
    const root = path.join(home, ".local/share/opencode");
    yield* fs.makeDirectory(root, { recursive: true });
    const db = new NodeSqlite.DatabaseSync(path.join(root, "opencode.db"));
    try {
      db.exec(`CREATE TABLE session(id,directory,title,time_updated,parent_id);
 CREATE TABLE message(id,session_id,time_created,data);
 CREATE TABLE part(id,message_id,session_id,data);
 INSERT INTO message VALUES ('m','ses',100,'{"role":"user"}');
 INSERT INTO part VALUES ('p','m','ses','{"type":"text","text":"Run checks"}');`);
      db.prepare("INSERT INTO session VALUES ('ses',?,'Checks',100,NULL)").run(cwd);
    } finally {
      db.close();
    }
    const results = yield* Effect.promise(() => scanSessions(home));
    expect(results.map((r) => r.provider).sort()).toEqual(["claude", "codex", "opencode"]);
    const imported = yield* Effect.promise(() => scanSessions(home, "claude", "demo"));
    expect(imported[0]?.messages.map((m) => m.text)).toEqual(["Fix search", "Fixed"]);
    expect(results.flatMap((r) => r.messages.map((m) => m.text)).sort()).toEqual([
      "Fixed",
      "Review help",
      "Run checks",
    ]);
    expect(yield* fs.readDirectory(root)).toEqual(["opencode.db"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
