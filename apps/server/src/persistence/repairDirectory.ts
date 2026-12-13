import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

const OWNER = "owner.sqlite";

const removeRepairDirectory = Effect.fn("removeRepairDirectory")(
  function* (folder: string, origin: "scope" | "sweep") {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.lstat(folder);
    if (
      directory.type !== "Directory" ||
      (directory.mode & 0o077) !== 0 ||
      Option.getOrNull(directory.uid) !== process.geteuid?.()
    ) {
      return;
    }
    const files = yield* fs.readDirectory(folder);
    // The creator locks the owner before creating verify. Never race it at startup.
    if (origin === "sweep" && (!files.includes(OWNER) || !files.includes("verify"))) return;
    for (const name of files) {
      if (name !== OWNER && !/^verify(?:-wal)?(?:-wal|-journal|-shm)?$/.test(name)) return;
      const info = yield* fs.lstat(path.join(folder, name));
      if (info.type !== "File") return;
      if (name === OWNER && (Number(info.size) !== 0 || Option.getOrNull(info.nlink) !== 1n)) {
        return;
      }
    }
    const owner = path.join(folder, OWNER);
    if (origin === "sweep") {
      const idle = yield* Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`SELECT 1 FROM sqlite_schema`,
      ).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: owner, readonly: true })),
        Effect.isSuccess,
      );
      if (!idle) return;
    }

    // Keep the markers until last in case cleanup itself is interrupted. A published
    // WAL has its own hard link beside the database.
    for (const name of files) {
      if (name !== OWNER && name !== "verify") yield* fs.remove(path.join(folder, name));
    }
    if (files.includes("verify")) yield* fs.remove(path.join(folder, "verify"));
    if (files.includes(OWNER)) yield* fs.remove(owner);
    yield* fs.remove(folder);
  },
  Effect.ignore({ log: true }),
);

export const makeRepairDirectory = Effect.fn("makeRepairDirectory")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ directory, prefix: ".v2-repair-" }),
    (folder) => removeRepairDirectory(folder, "scope"),
  );
  // PIDs can be reused or identical in different containers. SQLite holds this
  // lock until scope exit or process death. The empty owner needs no disk journal.
  const layer = yield* Layer.build(NodeSqliteClient.layer({ filename: path.join(folder, OWNER) }));
  const lock = Context.get(layer, SqlClient.SqlClient);
  yield* lock`PRAGMA journal_mode = MEMORY`;
  yield* lock`BEGIN EXCLUSIVE`;
  return folder;
});

export const removeAbandonedRepairs = Effect.fn("removeAbandonedRepairs")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const entry of yield* fs.readDirectory(directory)) {
      if (/^\.v2-repair-[A-Za-z0-9]{6}$/.test(entry)) {
        yield* removeRepairDirectory(path.join(directory, entry), "sweep");
      }
    }
  },
  Effect.ignore({ log: true }),
);
