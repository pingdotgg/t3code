import { LabServantRefusal } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { LabServantJobStopped } from "../LabServantJobs.ts";
import type * as LabServantExec from "../LabServantExec.ts";
import * as LabServantMysql from "../LabServantMysql.ts";
import {
  identifier,
  literal,
  schemaObjectsQuery,
  tableCountQuery,
  type MysqlRow,
} from "./mysql.ts";

export interface CopyOptions {
  readonly source: string;
  readonly target: string;
  /** Tables created without rows, such as Telescope history. */
  readonly skipData?: ReadonlyArray<string>;
  /** Parallel sessions for row copies. */
  readonly workers?: number;
  /** Ends the copy between tables when the job was asked to stop. */
  readonly checkpoint?: Effect.Effect<void, LabServantJobStopped>;
  readonly progress?: (detail: string) => Effect.Effect<void>;
  readonly log?: (line: string) => Effect.Effect<void>;
}

export interface CopyResult {
  readonly tables: number;
  readonly copied: number;
  readonly empty: number;
  readonly bytes: number;
  readonly method: "server" | "dump";
  readonly seconds: number;
}

// Never DISCARD/IMPORT TABLESPACE here: on MariaDB 10.11 it can deadlock table opens
// for every database on the server.
const PRELUDE =
  "SET SESSION foreign_key_checks=0, unique_checks=0, sql_mode='NO_AUTO_VALUE_ON_ZERO,NO_ENGINE_SUBSTITUTION';\nSET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED";
const DDL_BATCH = 40;

/**
 * Copies one schema into an existing, empty schema on the same server with INSERT …
 * SELECT on parallel READ COMMITTED sessions, so rows never leave the server and the
 * source stays writable. Views, triggers or routines fall back to a streamed mysqldump.
 */
export const copyDatabase = Effect.fn("LabServantDbCopy.copyDatabase")(function* (
  services: {
    readonly mysql: LabServantMysql.LabServantMysql["Service"];
    readonly exec: LabServantExec.LabServantExec["Service"];
  },
  options: CopyOptions,
) {
  const { mysql } = services;
  const started = yield* Clock.currentTimeMillis;
  const seconds = Effect.map(
    Clock.currentTimeMillis,
    (now) => Math.round((now - started) / 100) / 10,
  );
  const { source, target } = options;
  const s = identifier(source);
  const t = identifier(target);
  const skip = new Set(options.skipData ?? []);
  const log = options.log ?? (() => Effect.void);
  const progress = options.progress ?? (() => Effect.void);
  const checkpoint = options.checkpoint ?? Effect.void;

  if (Number(yield* mysql.value(tableCountQuery(target))) > 0)
    return yield* new LabServantRefusal({ reason: "database-config-changed" });

  if (Number(yield* mysql.value(schemaObjectsQuery(source))) > 0) {
    yield* log("The source has views, triggers, routines or events; copying with mysqldump.");
    yield* progress("Copying with mysqldump");
    yield* dumpCopy(services, options);
    return {
      tables: 0,
      copied: 0,
      empty: 0,
      bytes: 0,
      method: "dump",
      seconds: yield* seconds,
    } satisfies CopyResult;
  }

  const tables = (yield* mysql.query(
    `SELECT table_name, COALESCE(data_length+index_length,0) FROM information_schema.tables WHERE table_schema=${literal(source)} AND table_type='BASE TABLE'`,
  )).map(([name, bytes]) => ({ name: name!, bytes: Number(bytes) }));
  // Generated columns can't take inserted values, so those tables name their columns.
  const generated = new Map<string, string>();
  for (const [table, columns] of yield* mysql.query(
    `SELECT table_name, GROUP_CONCAT(CONCAT('\`',column_name,'\`') ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema=${literal(source)} AND extra NOT LIKE '%GENERATED%' AND table_name IN (SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema=${literal(source)} AND extra LIKE '%GENERATED%') GROUP BY table_name`,
  ))
    generated.set(table!, columns!);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const open = mysql.session.pipe(Effect.tap((session) => session.run(PRELUDE)));
      const main = yield* open;
      yield* progress(`Creating ${tables.length} tables`);
      const ddl: string[] = [];
      for (const table of tables) {
        const rows: ReadonlyArray<MysqlRow> = yield* main.run(
          `SHOW CREATE TABLE ${s}.${identifier(table.name)}`,
        );
        const definition = rows[0]?.[1];
        if (definition == null)
          return yield* new LabServantRefusal({ reason: "database-config-changed" });
        ddl.push(`${definition};`);
      }
      yield* checkpoint;
      for (let index = 0; index < ddl.length; index += DDL_BATCH)
        yield* main.run(`USE ${t};\n${ddl.slice(index, index + DDL_BATCH).join("\n")}`);

      // Largest first so one big table does not finish last on a single worker.
      const queue = tables
        .filter((table) => !skip.has(table.name))
        .sort((a, b) => b.bytes - a.bytes);
      const total = queue.reduce((sum, table) => sum + table.bytes, 0);
      let done = 0;
      let doneBytes = 0;
      let next = 0;
      const report = Effect.suspend(() =>
        progress(
          `Copying rows · ${done}/${queue.length} tables · ${Math.round((doneBytes / Math.max(total, 1)) * 100)}%`,
        ),
      );
      yield* report;
      const workers = Math.max(1, Math.min(options.workers ?? 3, queue.length));
      const sessions = [main];
      for (let index = 1; index < workers; index++) sessions.push(yield* open);
      yield* Effect.forEach(
        sessions,
        (session) =>
          Effect.gen(function* () {
            while (next < queue.length) {
              yield* checkpoint;
              const table = queue[next++]!;
              const columns = generated.get(table.name);
              yield* session.run(
                `INSERT INTO ${t}.${identifier(table.name)}${columns ? ` (${columns})` : ""} SELECT ${columns ?? "*"} FROM ${s}.${identifier(table.name)}`,
              );
              done++;
              doneBytes += table.bytes;
              yield* report;
            }
          }),
        { concurrency: "unbounded", discard: true },
      );
      return {
        tables: tables.length,
        copied: queue.length,
        empty: tables.length - queue.length,
        bytes: total,
        method: "server",
        seconds: yield* seconds,
      } satisfies CopyResult;
    }),
  );
});

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Streams mysqldump straight into the target, without a temporary file. */
const dumpCopy = Effect.fn("LabServantDbCopy.dumpCopy")(function* (
  services: {
    readonly mysql: LabServantMysql.LabServantMysql["Service"];
    readonly exec: LabServantExec.LabServantExec["Service"];
  },
  options: CopyOptions,
) {
  const credentials = yield* services.mysql.credentials;
  const dump = [
    "mysqldump",
    "--protocol=TCP",
    `--host=${credentials.host}`,
    `--port=${credentials.port}`,
    `--user=${credentials.user}`,
    "--single-transaction",
    "--quick",
    "--routines",
    "--triggers",
    "--events",
    "--skip-lock-tables",
    "--column-statistics=0",
    "--set-gtid-purged=OFF",
    "--no-tablespaces",
    options.source,
  ];
  const restore = LabServantMysql.clientArgs(credentials, options.target);
  const pipeline = `set -o pipefail; ${dump.map(shellQuote).join(" ")} | ${restore.map(shellQuote).join(" ")}`;
  yield* services.exec.run(["/bin/bash", "-c", pipeline], {
    cwd: "/",
    env: LabServantMysql.clientEnv(credentials),
  });
  for (const table of options.skipData ?? [])
    yield* services.mysql
      .query(`TRUNCATE TABLE ${identifier(options.target)}.${identifier(table)}`)
      .pipe(Effect.ignore);
});
