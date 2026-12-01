import { type LabServantCommandError, LabServantRefusal } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import { notImplemented, notImplementedFn } from "./lib/notImplemented.ts";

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

// T1 replaces the query methods with the `mysql` client implementation.
export const layer = Layer.sync(LabServantMysql, () => {
  let configured: MysqlCredentials | undefined;
  return LabServantMysql.of({
    configure: Effect.fn("LabServantMysql.configure")(function* (credentials: MysqlCredentials) {
      yield* Effect.sync(() => {
        configured = credentials;
      });
    }),
    credentials: Effect.suspend(() =>
      configured === undefined
        ? Effect.fail(new LabServantRefusal({ reason: "not-configured" }))
        : Effect.succeed(configured),
    ),
    query: notImplementedFn,
    value: notImplementedFn,
    importFile: notImplementedFn,
    databases: notImplemented,
    session: notImplemented,
  });
});
