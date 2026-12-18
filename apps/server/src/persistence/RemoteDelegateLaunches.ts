import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceSqlError } from "./Errors.ts";

export interface RemoteDelegateLaunchRow {
  readonly commandId: string;
  readonly payloadJson: string;
}

/**
 * Remote `delegate_task` launches sent, or about to be sent, to a linked environment whose task
 * is not recorded here yet. Each row is cleared once the task is recorded or the launch refused.
 */
export class RemoteDelegateLaunchesRepository extends Context.Service<
  RemoteDelegateLaunchesRepository,
  {
    readonly put: (row: RemoteDelegateLaunchRow) => Effect.Effect<void, PersistenceSqlError>;
    readonly remove: (commandId: string) => Effect.Effect<void, PersistenceSqlError>;
    readonly list: Effect.Effect<ReadonlyArray<RemoteDelegateLaunchRow>, PersistenceSqlError>;
  }
>()("t3/persistence/RemoteDelegateLaunches/RemoteDelegateLaunchesRepository") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return RemoteDelegateLaunchesRepository.of({
    put: Effect.fn("RemoteDelegateLaunchesRepository.put")(
      function* ({ commandId, payloadJson }) {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO remote_delegate_launches (command_id, payload_json, created_at)
          VALUES (${commandId}, ${payloadJson}, ${now})
          ON CONFLICT (command_id) DO UPDATE SET payload_json = excluded.payload_json
        `;
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "putRemoteDelegateLaunch", cause }),
      ),
    ),
    remove: Effect.fn("RemoteDelegateLaunchesRepository.remove")(
      function* (commandId) {
        yield* sql`DELETE FROM remote_delegate_launches WHERE command_id = ${commandId}`;
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "removeRemoteDelegateLaunch", cause }),
      ),
    ),
    list: sql<RemoteDelegateLaunchRow>`
      SELECT command_id AS "commandId", payload_json AS "payloadJson"
      FROM remote_delegate_launches
      ORDER BY created_at
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "listRemoteDelegateLaunches", cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(RemoteDelegateLaunchesRepository, make);
