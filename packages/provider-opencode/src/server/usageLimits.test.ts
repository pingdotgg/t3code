import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { beforeEach } from "vite-plus/test";

import { clearOpenCodeUsageCredentialCaches, readOpenCodeGoUsageLimits } from "./usageLimits.ts";

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

beforeEach(() => {
  clearOpenCodeUsageCredentialCaches();
});

it.layer(layer)("OpenCode Go usage limits caching and key preference", (it) => {
  it.effect(
    "caches unchanged DB/auth.json reads and tries the last-succeeded key first while preserving precedence on change",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dataHome = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(`${dataHome}/opencode`);
        yield* fs.writeFileString(
          `${dataHome}/opencode/auth.json`,
          JSON.stringify({ "opencode-go": { type: "api", key: "go-key" } }),
        );
        const database = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(`${dataHome}/opencode/opencode.db`)),
          (db) => Effect.sync(() => db.close()),
        );
        database.exec(
          "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, value text, active integer, time_created integer, time_updated integer)",
        );
        const insert = database.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?)");
        insert.run(
          "cred_console",
          "opencode",
          JSON.stringify({ type: "key", key: "console-key" }),
          1,
          2,
          2,
        );
        insert.run(
          "cred_go",
          "opencode-go",
          JSON.stringify({ type: "key", key: "stored-go-key" }),
          1,
          2,
          2,
        );

        let authReads = 0;
        const countingFs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (filePath, encoding) => {
            if (filePath.endsWith("auth.json")) authReads += 1;
            return fs.readFileString(filePath, encoding);
          },
        };

        const window = { percent: 15, resetsAt: "2026-09-17T12:00:00.000Z" };
        let statuses: Record<string, number> = {
          "console-key": 403,
          "stored-go-key": 200,
          "go-key": 200,
        };
        const authorizations: Array<string> = [];
        const client = HttpClient.make((request) => {
          const key = (request.headers.authorization ?? "").replace("Bearer ", "");
          authorizations.push(key);
          const status = statuses[key] ?? 401;
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                { usage: { rolling: window, weekly: window, monthly: window } },
                { status },
              ),
            ),
          );
        });

        const read = () =>
          readOpenCodeGoUsageLimits({
            enabled: true,
            serverUrl: "",
            environment: { XDG_DATA_HOME: dataHome },
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, countingFs),
            Effect.provideService(HttpClient.HttpClient, client),
          );

        // First call tries exact precedence: console-key (403) -> stored-go-key (200).
        const first = yield* read();
        NodeAssert.equal(first.unavailable, undefined);
        NodeAssert.deepEqual(authorizations, ["console-key", "stored-go-key"]);
        NodeAssert.equal(authReads, 1);

        // Second call with unchanged files hits auth.json & DB caches and tries stored-go-key first.
        authorizations.length = 0;
        const second = yield* read();
        NodeAssert.equal(second.unavailable, undefined);
        NodeAssert.deepEqual(authorizations, ["stored-go-key"]);
        NodeAssert.equal(authReads, 1);

        // If the preferred key starts returning 401, fall back in exact precedence order.
        authorizations.length = 0;
        statuses = { "console-key": 200, "stored-go-key": 401, "go-key": 200 };
        const third = yield* read();
        NodeAssert.equal(third.unavailable, undefined);
        NodeAssert.deepEqual(authorizations, ["stored-go-key", "console-key"]);

        // Updating the DB invalidates cached keys and key preference, restoring precedence order.
        authorizations.length = 0;
        statuses = { "console-key-v2": 200, "stored-go-key": 200, "go-key": 200 };
        database
          .prepare("UPDATE credential SET value = ? WHERE id = 'cred_console'")
          .run(JSON.stringify({ type: "key", key: "console-key-v2" }));
        const fourth = yield* read();
        NodeAssert.equal(fourth.unavailable, undefined);
        NodeAssert.deepEqual(authorizations, ["console-key-v2"]);
      }).pipe(Effect.scoped),
  );

  it.effect("does not cache transient SQLite errors such as SQLITE_BUSY", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataHome = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${dataHome}/opencode`);
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(`${dataHome}/opencode/opencode.db`)),
        (db) => Effect.sync(() => db.close()),
      );
      database.exec(
        "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, value text, active integer, time_created integer, time_updated integer)",
      );
      database
        .prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          "cred_console",
          "opencode",
          JSON.stringify({ type: "key", key: "console-key" }),
          1,
          2,
          2,
        );

      const window = { percent: 22, resetsAt: "2026-09-17T12:00:00.000Z" };
      const authorizations: Array<string> = [];
      const client = HttpClient.make((request) => {
        const key = (request.headers.authorization ?? "").replace("Bearer ", "");
        authorizations.push(key);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              { usage: { rolling: window, weekly: window, monthly: window } },
              { status: 200 },
            ),
          ),
        );
      });

      const read = () =>
        readOpenCodeGoUsageLimits({
          enabled: true,
          serverUrl: "",
          environment: { XDG_DATA_HOME: dataHome },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      // Hold an exclusive SQLite lock so readStoredApiKeys hits SQLITE_BUSY while the DB file
      // fingerprint remains valid and unchanged.
      database.exec("BEGIN EXCLUSIVE");
      const locked = yield* Effect.ensuring(
        read(),
        Effect.sync(() => {
          database.exec("ROLLBACK");
        }),
      );
      NodeAssert.equal(locked.unavailable?.reason, "unsupported");
      NodeAssert.deepEqual(authorizations, []);

      // With the lock released and the exact same DB fingerprint, the next read must query
      // SQLite again instead of replaying a cached empty fallback.
      const unlocked = yield* read();
      NodeAssert.equal(unlocked.unavailable, undefined);
      NodeAssert.deepEqual(authorizations, ["console-key"]);
      NodeAssert.equal(unlocked.windows[0]?.usedPercent, 22);
    }).pipe(Effect.scoped),
  );
});
