import { LabServantCommandError, LabServantRefusal } from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as LabServantExec from "./LabServantExec.ts";
import { parseRows } from "./lib/mysql.ts";
import { shorten, stripAnsi } from "./lib/redaction.ts";

export interface MysqlCredentials {
  readonly host: string;
  readonly port: string;
  readonly user: string;
  readonly password: string;
}

export type MysqlRows = ReadonlyArray<ReadonlyArray<string | null>>;
export type MysqlError = LabServantCommandError | LabServantRefusal;

/** One interactive `mysql` session; statements run in order on the same connection. */
export interface MysqlSession {
  readonly run: (sql: string) => Effect.Effect<MysqlRows, MysqlError>;
}

/**
 * The local database server through the `mysql` client (no driver dependency).
 * Every call refuses `not-configured` until Core configures the source's credentials,
 * and `unavailable-on-machine` when there is no `mysql` client.
 */
export class LabServantMysql extends Context.Service<
  LabServantMysql,
  {
    readonly configure: (credentials: MysqlCredentials) => Effect.Effect<void>;
    readonly credentials: Effect.Effect<MysqlCredentials, LabServantRefusal>;
    /** Rows of a batch query, fields unescaped; NULL becomes `null`. */
    readonly query: (sql: string, database?: string) => Effect.Effect<MysqlRows, MysqlError>;
    readonly value: (sql: string, database?: string) => Effect.Effect<string | null, MysqlError>;
    readonly importFile: (path: string, database: string) => Effect.Effect<void, MysqlError>;
    readonly databases: Effect.Effect<ReadonlyArray<string>, MysqlError>;
    /** A session kept open until the scope closes; used for copies on parallel connections. */
    readonly session: Effect.Effect<MysqlSession, MysqlError, Scope.Scope>;
  }
>()("t3/labservant/LabServantMysql") {}

/** `mysql` client arguments for the configured server; the password travels in MYSQL_PWD. */
export function clientArgs(credentials: MysqlCredentials, database?: string): Array<string> {
  return [
    "mysql",
    "--protocol=TCP",
    `--host=${credentials.host}`,
    `--port=${credentials.port}`,
    `--user=${credentials.user}`,
    "--batch",
    "--skip-column-names",
    "--default-character-set=utf8mb4",
    ...(database === undefined ? [] : [database]),
  ];
}

export const clientEnv = (credentials: MysqlCredentials) => ({ MYSQL_PWD: credentials.password });

const ERROR_OUTPUT_LIMIT = 3000;
const CLOSE_TIMEOUT = "5 seconds";

// A command that never started (no exit code, no signal) or a shell's "not found" means no client.
const missingClient = (error: LabServantCommandError) =>
  (error.exitCode === null && error.signal === null) || error.exitCode === 127;

const toMysqlError = (error: LabServantCommandError): MysqlError =>
  missingClient(error) ? new LabServantRefusal({ reason: "unavailable-on-machine" }) : error;

const make = Effect.gen(function* () {
  const exec = yield* LabServantExec.LabServantExec;
  let configured: MysqlCredentials | undefined;

  const credentials = Effect.suspend(() =>
    configured === undefined
      ? Effect.fail(new LabServantRefusal({ reason: "not-configured" }))
      : Effect.succeed(configured),
  );

  const run = (
    database: string | undefined,
    input: { readonly input: string } | { readonly inputFile: string },
  ) =>
    credentials.pipe(
      Effect.flatMap((current) =>
        exec
          .run(clientArgs(current, database), { cwd: "/", env: clientEnv(current), ...input })
          .pipe(Effect.mapError(toMysqlError)),
      ),
    );

  const query = Effect.fn("LabServantMysql.query")(function* (sql: string, database?: string) {
    return parseRows(yield* run(database, { input: sql }));
  });

  const value = Effect.fn("LabServantMysql.value")(function* (sql: string, database?: string) {
    return (yield* query(sql, database))[0]?.[0] ?? null;
  });

  const importFile = Effect.fn("LabServantMysql.importFile")(function* (
    path: string,
    database: string,
  ) {
    yield* run(database, { inputFile: path });
  });

  const sessionError = (exitCode: number | null, stderr: string) =>
    new LabServantCommandError({
      command: "mysql",
      exitCode,
      signal: null,
      output: shorten(exec.redactor.scrub(stripAnsi(stderr)).trim(), ERROR_OUTPUT_LIMIT),
    });

  const session = Effect.gen(function* () {
    const current = yield* credentials;
    const child = yield* exec
      .spawn([...clientArgs(current), "--unbuffered"], { cwd: "/", env: clientEnv(current) })
      .pipe(Effect.mapError(toMysqlError));
    let stderr = "";
    const stderrDone = yield* child.stderr.pipe(
      Stream.runForEach((text) =>
        Effect.sync(() => {
          stderr = (stderr + text).slice(-ERROR_OUTPUT_LIMIT * 2);
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    const chunks = yield* Queue.unbounded<string, Cause.Done>();
    yield* child.stdout.pipe(
      Stream.runForEach((text) => Queue.offer(chunks, text)),
      Effect.ignore,
      Effect.ensuring(Queue.end(chunks)),
      Effect.forkScoped,
    );
    // Closing stdin lets the client end the connection itself; the spawn scope kills it after.
    yield* Effect.addFinalizer(() =>
      child.endInput.pipe(
        Effect.andThen(child.wait.pipe(Effect.timeoutOption(CLOSE_TIMEOUT))),
        Effect.ignore,
      ),
    );

    const ended = Effect.gen(function* () {
      yield* Fiber.join(stderrDone);
      const exitCode = yield* child.wait.pipe(Effect.orElseSucceed(() => null));
      return yield* sessionError(exitCode, stderr || `mysql session ended (${exitCode})`);
    });

    const statements = yield* Semaphore.make(1);
    let buffer = "";
    let counter = 0;
    const runStatement = Effect.fn("LabServantMysql.session.run")(function* (sql: string) {
      const marker = `__t3_lsm_${++counter}__`;
      yield* child.write(`${sql.trim().replace(/;$/, "")};\nSELECT '${marker}';\n`);
      while (true) {
        const index = buffer.indexOf(`${marker}\n`);
        if (index !== -1) {
          const output = buffer.slice(0, index);
          buffer = buffer.slice(index + marker.length + 1);
          return parseRows(output);
        }
        const chunk = yield* Queue.take(chunks).pipe(Effect.catch(() => ended));
        buffer += chunk;
      }
    });
    return { run: (sql) => statements.withPermits(1)(runStatement(sql)) } satisfies MysqlSession;
  });

  return LabServantMysql.of({
    configure: Effect.fn("LabServantMysql.configure")(function* (next: MysqlCredentials) {
      yield* Effect.sync(() => {
        configured = next;
      });
    }),
    credentials,
    query,
    value,
    importFile,
    databases: query("SHOW DATABASES").pipe(
      Effect.map((rows) => rows.flatMap((row) => (row[0] == null ? [] : [row[0]]))),
    ),
    session,
  });
});

export const layer = Layer.effect(LabServantMysql, make);
