import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { SocietyError, isSocietyError } from "../src/core/errors.ts";
import { SocietyEventBus } from "../src/core/events.ts";
import { SocietyStore, openMemoryStore } from "../src/core/store.ts";

const EXPECTED_TABLES = [
  "memory_leaves",
  "memory_leaves_fts",
  "memory_nodes",
  "prompt_changes",
  "prompt_seen",
  "society_agents",
  "society_kv",
  "society_messages",
  "society_notifications",
  "society_projects",
  "society_todos",
  "society_watches",
] as const;

const EXPECTED_TRIGGERS = ["memory_leaves_ai", "memory_leaves_ad", "memory_leaves_au"] as const;

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "society-store-"));
  try {
    return fn(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

const namesOfType = (store: SocietyStore, type: "table" | "trigger"): string[] =>
  store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = ?")
    .all(type)
    .map((row) => String(row.name));

describe("SocietyStore", () => {
  it("opens an in-memory database and a WAL file database in a missing directory", () => {
    const memory = openMemoryStore();
    expect(memory.dbPath).toBe(":memory:");
    expect(memory.db.isOpen).toBe(true);
    memory.close();
    expect(memory.db.isOpen).toBe(false);

    withTempDir((dir) => {
      const dbPath = NodePath.join(dir, "nested", "data", "society.db");
      const store = new SocietyStore(dbPath);
      try {
        expect(store.dbPath).toBe(dbPath);
        expect(NodeFS.existsSync(dbPath)).toBe(true);
        const journal = store.db.prepare("PRAGMA journal_mode").get();
        expect(String(journal?.journal_mode).toLowerCase()).toBe("wal");
        const foreignKeys = store.db.prepare("PRAGMA foreign_keys").get();
        expect(Number(foreignKeys?.foreign_keys)).toBe(1);
      } finally {
        store.close();
      }
    });
  });

  it("re-opens an existing database idempotently without losing data", () => {
    withTempDir((dir) => {
      const dbPath = NodePath.join(dir, "society.db");
      const first = new SocietyStore(dbPath);
      first.setKv("greeting", "hello");
      first.close();

      const second = new SocietyStore(dbPath);
      try {
        expect(second.getKv("greeting")).toBe("hello");
        // Schema initialization runs again on the existing file and must not throw.
        expect(namesOfType(second, "table")).toEqual(expect.arrayContaining([...EXPECTED_TABLES]));
      } finally {
        second.close();
      }
    });
  });

  it("creates all 12 society tables and the memory FTS5 triggers", () => {
    const store = openMemoryStore();
    try {
      expect(namesOfType(store, "table")).toEqual(expect.arrayContaining([...EXPECTED_TABLES]));
      expect(namesOfType(store, "trigger")).toEqual(expect.arrayContaining([...EXPECTED_TRIGGERS]));
    } finally {
      store.close();
    }
  });

  it("keeps memory_leaves_fts synchronized through insert, update and delete triggers", () => {
    const store = openMemoryStore();
    try {
      const insertLeaf = store.db.prepare(
        `INSERT INTO memory_leaves (scope, source_type, source_ref, author, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insertLeaf.run(
        "global",
        "message",
        "msg_1",
        "master",
        "walrus migrations need a checkpoint",
        "2026-01-01T00:00:00.000Z",
      );
      insertLeaf.run(
        "project:alpha",
        "note",
        null,
        "alpha",
        "binary tree compaction summary notes",
        "2026-01-01T00:00:01.000Z",
      );

      const match = (query: string): Array<Record<string, unknown>> =>
        store.db
          .prepare(
            `SELECT rowid, content FROM memory_leaves_fts
             WHERE memory_leaves_fts MATCH ? ORDER BY rowid`,
          )
          .all(query);

      expect(match("walrus")).toHaveLength(1);
      expect(String(match("walrus")[0]?.content)).toContain("walrus migrations");
      expect(match("compaction")).toHaveLength(1);
      expect(match("nonexistentterm")).toHaveLength(0);

      // Update: the old text stops matching and the new text starts.
      store.db
        .prepare("UPDATE memory_leaves SET content = ? WHERE id = ?")
        .run("updated text mentioning pangolin", 1);
      expect(match("walrus")).toHaveLength(0);
      expect(match("pangolin")).toHaveLength(1);
      expect(match("compaction")).toHaveLength(1);

      // Delete: the removed leaf stops matching, the other one stays.
      store.db.prepare("DELETE FROM memory_leaves WHERE id = ?").run(1);
      expect(match("pangolin")).toHaveLength(0);
      expect(match("compaction")).toHaveLength(1);

      // FTS5 integrity-check verifies the index matches the external content table.
      expect(() =>
        store.db.exec("INSERT INTO memory_leaves_fts(memory_leaves_fts) VALUES('integrity-check')"),
      ).not.toThrow();
    } finally {
      store.close();
    }
  });

  it("commits and rolls back transactions, including nested savepoints", () => {
    const store = openMemoryStore();
    try {
      const committed = store.transaction(() => {
        store.setKv("outer", "1");
        store.transaction(() => {
          store.setKv("inner", "2");
        });
        return 42;
      });
      expect(committed).toBe(42);
      expect(store.getKv("outer")).toBe("1");
      expect(store.getKv("inner")).toBe("2");

      // An error escaping the outer transaction rolls back both levels.
      expect(() =>
        store.transaction(() => {
          store.setKv("rolled_outer", "3");
          store.transaction(() => {
            store.setKv("rolled_inner", "4");
          });
          throw new Error("outer boom");
        }),
      ).toThrow("outer boom");
      expect(store.getKv("rolled_outer")).toBeNull();
      expect(store.getKv("rolled_inner")).toBeNull();

      // A caught inner failure rolls back only the savepoint; the outer work still commits.
      store.transaction(() => {
        store.setKv("kept", "5");
        expect(() =>
          store.transaction(() => {
            store.setKv("discarded", "6");
            throw new Error("inner boom");
          }),
        ).toThrow("inner boom");
        store.setKv("also_kept", "7");
      });
      expect(store.getKv("kept")).toBe("5");
      expect(store.getKv("discarded")).toBeNull();
      expect(store.getKv("also_kept")).toBe("7");

      // The depth counter resets after failures, so later transactions still work.
      store.transaction(() => {
        store.setKv("after", "8");
      });
      expect(store.getKv("after")).toBe("8");
    } finally {
      store.close();
    }
  });

  it("reads, writes, updates and deletes key/value entries including JSON", () => {
    const store = openMemoryStore();
    try {
      expect(store.getKv("missing")).toBeNull();
      expect(store.getKvJson("missing")).toBeNull();

      store.setKv("plain", "value", "2026-01-01T00:00:00.000Z");
      expect(store.getKv("plain")).toBe("value");
      const stamped = store.db
        .prepare("SELECT value, updated_at FROM society_kv WHERE key = ?")
        .get("plain");
      expect(stamped?.value).toBe("value");
      expect(stamped?.updated_at).toBe("2026-01-01T00:00:00.000Z");

      store.setKv("plain", "next");
      expect(store.getKv("plain")).toBe("next");
      const auto = store.db.prepare("SELECT updated_at FROM society_kv WHERE key = ?").get("plain");
      expect(Number.isNaN(Date.parse(String(auto?.updated_at)))).toBe(false);

      store.setKvJson("json", { a: 1, list: [1, 2, 3] });
      expect(store.getKvJson<{ a: number; list: number[] }>("json")).toEqual({
        a: 1,
        list: [1, 2, 3],
      });

      store.deleteKv("json");
      expect(store.getKv("json")).toBeNull();
      expect(store.getKvJson("json")).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("SocietyEventBus", () => {
  it("assigns monotonic sequence numbers and replays events after a cursor", () => {
    const bus = new SocietyEventBus();
    expect(bus.latestSeq()).toBe(0);
    expect(bus.since(0)).toEqual([]);

    const first = bus.emit("agent.created", { id: "a" });
    const second = bus.emit("agent.updated", { id: "a", activity: "working" });

    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(bus.latestSeq()).toBe(2);
    expect(first.type).toBe("agent.created");
    expect(first.payload).toEqual({ id: "a" });
    expect(second.payload).toEqual({ id: "a", activity: "working" });
    expect(Number.isNaN(Date.parse(first.ts))).toBe(false);

    expect(bus.since(0)).toEqual([first, second]);
    expect(bus.since(1)).toEqual([second]);
    expect(bus.since(2)).toEqual([]);
  });

  it("bounds the replay buffer to the ring buffer size", () => {
    const bus = new SocietyEventBus(3);
    for (let i = 1; i <= 5; i++) bus.emit("tick", i);
    expect(bus.latestSeq()).toBe(5);
    expect(bus.since(0).map((event) => event.seq)).toEqual([3, 4, 5]);
    expect(bus.since(3).map((event) => event.seq)).toEqual([4, 5]);
    expect(bus.since(5)).toEqual([]);
  });

  it("delivers events to subscribers until they unsubscribe", () => {
    const bus = new SocietyEventBus();
    const seen: number[] = [];
    const unsubscribe = bus.subscribe((event) => seen.push(event.seq));
    bus.emit("one", null);
    bus.emit("two", null);
    unsubscribe();
    bus.emit("three", null);
    expect(seen).toEqual([1, 2]);
  });

  it("isolates listener errors so other subscribers still receive events", () => {
    const bus = new SocietyEventBus();
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error("bad subscriber");
    });
    bus.subscribe((event) => seen.push(event.type));
    const event = bus.emit("ok", { fine: true });
    expect(event.seq).toBe(1);
    expect(seen).toEqual(["ok"]);
  });
});

describe("SocietyError", () => {
  it("maps each code to its HTTP status", () => {
    const cases = [
      ["not_found", 404],
      ["invalid_request", 400],
      ["conflict", 409],
      ["unauthorized", 401],
      ["internal", 500],
    ] as const;

    for (const [code, statusCode] of cases) {
      const error = new SocietyError(code, `message for ${code}`);
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(SocietyError);
      expect(error.name).toBe("SocietyError");
      expect(error.message).toBe(`message for ${code}`);
      expect(error.code).toBe(code);
      expect(error.statusCode).toBe(statusCode);
      expect(isSocietyError(error)).toBe(true);
    }
  });

  it("recognizes only SocietyError instances", () => {
    expect(isSocietyError(new SocietyError("conflict", "duplicate"))).toBe(true);
    expect(isSocietyError(new Error("plain"))).toBe(false);
    expect(isSocietyError({ code: "not_found", statusCode: 404 })).toBe(false);
    expect(isSocietyError(null)).toBe(false);
    expect(isSocietyError(undefined)).toBe(false);
  });

  it("keeps the underlying cause through ErrorOptions", () => {
    const cause = new Error("root cause");
    const error = new SocietyError("internal", "wrapped", { cause });
    expect(error.cause).toBe(cause);
  });
});
