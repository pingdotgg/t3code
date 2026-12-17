import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as MemoryFiles from "./MemoryFiles.ts";

const scopedDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-files-" });
  return { fs, path, root, memoryDir: path.join(root, "memory") };
});

it("encodes a project folder the way Claude names its project directory", () => {
  assert.strictEqual(
    MemoryFiles.encodeClaudeProjectDir("E:\\CLAUDE PROJECTS\\T3 CODE"),
    "E--CLAUDE-PROJECTS-T3-CODE",
  );
});

it.effect("rejects names that leave the memory directory and touches nothing outside it", () =>
  Effect.gen(function* () {
    const { fs, root, memoryDir } = yield* scopedDir;
    for (const name of [
      "../x.md",
      "..\\x.md",
      "C:\\x.md",
      "/etc/x.md",
      "sub/x.md",
      "..md",
      "x.txt",
      "",
    ]) {
      const written = yield* Effect.flip(MemoryFiles.writeMemoryFile(memoryDir, name, "no"));
      assert.strictEqual(written._tag, "MemoryPathError");
      const read = yield* Effect.flip(MemoryFiles.readMemoryFile(memoryDir, name));
      assert.strictEqual(read._tag, "MemoryPathError");
      const removed = yield* Effect.flip(MemoryFiles.removeMemoryFile(memoryDir, name));
      assert.strictEqual(removed._tag, "MemoryPathError");
    }
    assert.isFalse(yield* fs.exists(`${root}/x.md`));
    assert.isFalse(yield* fs.exists(`${root}/../x.md`));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("writes, lists and reads a memory file; a missing directory lists empty", () =>
  Effect.gen(function* () {
    const { memoryDir } = yield* scopedDir;
    assert.deepStrictEqual(yield* MemoryFiles.listMemoryFiles(memoryDir), []);
    yield* MemoryFiles.writeMemoryFile(memoryDir, "a.md", "hello");
    yield* MemoryFiles.writeMemoryFile(memoryDir, "b.md", "world");
    const files = yield* MemoryFiles.listMemoryFiles(memoryDir);
    assert.deepStrictEqual(
      files.map((file) => [file.name, file.size]),
      [
        ["a.md", 5],
        ["b.md", 5],
      ],
    );
    assert.strictEqual(yield* MemoryFiles.readMemoryFile(memoryDir, "a.md"), "hello");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("removing a file also removes its line from MEMORY.md", () =>
  Effect.gen(function* () {
    const { fs, path, memoryDir } = yield* scopedDir;
    yield* MemoryFiles.writeMemoryFile(memoryDir, "keep.md", "k");
    yield* MemoryFiles.writeMemoryFile(memoryDir, "drop.md", "d");
    yield* MemoryFiles.writeMemoryFile(
      memoryDir,
      "MEMORY.md",
      "- [Keep](keep.md) — stays\n- [Drop](drop.md) — goes\n",
    );
    yield* MemoryFiles.removeMemoryFile(memoryDir, "drop.md");
    assert.isFalse(yield* fs.exists(path.join(memoryDir, "drop.md")));
    assert.strictEqual(
      yield* fs.readFileString(path.join(memoryDir, "MEMORY.md")),
      "- [Keep](keep.md) — stays\n",
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a missing claude-mem database lists no notes", () =>
  Effect.gen(function* () {
    const { path, root } = yield* scopedDir;
    const notes = yield* MemoryFiles.claudeMemObservations(
      path.join(root, "missing.db"),
      "T3 CODE",
      50,
    );
    assert.deepStrictEqual(notes, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lists the project's claude-mem notes newest first, worktree projects included", () =>
  Effect.gen(function* () {
    const { path, root } = yield* scopedDir;
    const dbPath = path.join(root, "claude-mem.db");
    const db = new NodeSqlite.DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE observations (id INTEGER PRIMARY KEY, project TEXT NOT NULL, type TEXT NOT NULL, title TEXT, created_at_epoch INTEGER NOT NULL)",
    );
    const insert = db.prepare(
      "INSERT INTO observations (id, project, type, title, created_at_epoch) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run(1, "T3 CODE", "decision", "old", 100);
    insert.run(2, "T3 CODE/t3-abc", "bugfix", "newest", 300);
    insert.run(3, "T3 CODEX", "decision", "other project", 400);
    insert.run(4, "T3 CODE", "discovery", null, 200);
    db.close();
    const notes = yield* MemoryFiles.claudeMemObservations(dbPath, "T3 CODE", 50);
    assert.deepStrictEqual(
      notes.map((note) => [note.id, note.title]),
      [
        [2, "newest"],
        [4, ""],
        [1, "old"],
      ],
    );
    const limited = yield* MemoryFiles.claudeMemObservations(dbPath, "T3 CODE", 1);
    assert.strictEqual(limited.length, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
