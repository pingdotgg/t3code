import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  convertPendingNoCopyOnWrite,
  copyPathOf,
  pendingPathOf,
  replaceWithNoCopyOnWriteCopy,
} from "./noCopyOnWriteConversion.ts";

const makeDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-no-cow-" });
  const dbPath = path.join(directory, "statev2.sqlite");
  const open = Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { timeout: 0 })),
    (database) => Effect.sync(() => database.close()),
  );
  const rows = Effect.scoped(
    Effect.map(open, (database) =>
      database
        .prepare("SELECT body FROM kept")
        .all()
        .map((row) => row.body),
    ),
  );
  yield* Effect.scoped(
    Effect.map(open, (database) => {
      database.exec("PRAGMA journal_mode = WAL; CREATE TABLE kept (body TEXT)");
      database.exec("INSERT INTO kept VALUES ('kept')");
      database.exec("CREATE TABLE filler AS SELECT randomblob(500000)");
    }),
  );
  return { dbPath, open, rows };
});

it.effect(
  "replaces the database file only while no other connection uses it, and a connection opened before cannot use the old file",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dbPath, open, rows } = yield* makeDatabase;

      const refused = yield* Effect.scoped(
        Effect.gen(function* () {
          (yield* open).prepare("SELECT body FROM kept").all();
          return yield* Effect.flip(replaceWithNoCopyOnWriteCopy(dbPath));
        }),
      );
      assert.include(refused.message, "Could not lock the database file");
      assert.isFalse(yield* fs.exists(copyPathOf(dbPath)));

      // Main leaves a second name for the database readable; replacing the file would not.
      const linkPath = `${dbPath}.link`;
      yield* fs.link(dbPath, linkPath);
      const linked = yield* Effect.flip(replaceWithNoCopyOnWriteCopy(dbPath));
      assert.include(linked.message, "Could not replace the database file");
      const viaLink = new NodeSqlite.DatabaseSync(linkPath);
      assert.equal(viaLink.prepare("SELECT body FROM kept").get()?.body, "kept");
      viaLink.close();
      assert.deepEqual(yield* rows, ["kept"]);
      yield* fs.remove(linkPath);

      const earlier = yield* open;
      yield* replaceWithNoCopyOnWriteCopy(dbPath);
      assert.isFalse(yield* fs.exists(copyPathOf(dbPath)));
      const server = yield* open;
      server.exec("PRAGMA journal_mode = WAL; INSERT INTO kept VALUES ('server')");
      // On the old file, this would checkpoint the server's WAL into a file nobody reads.
      assert.throws(
        () => earlier.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(),
        /not a database/,
      );
      assert.throws(() => earlier.exec("INSERT INTO kept VALUES ('earlier')"), /not a database/);
      assert.deepEqual(yield* rows, ["kept", "server"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a start on another filesystem keeps the database and drops what an interrupted conversion left",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dbPath, rows } = yield* makeDatabase;
      yield* fs.writeFileString(pendingPathOf(dbPath), "");
      yield* fs.writeFile(copyPathOf(dbPath), new Uint8Array(8192));

      yield* convertPendingNoCopyOnWrite(dbPath);

      assert.deepEqual(yield* rows, ["kept"]);
      assert.isFalse(yield* fs.exists(pendingPathOf(dbPath)));
      assert.isFalse(yield* fs.exists(copyPathOf(dbPath)));
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(NodeServices.layer),
    ),
);
