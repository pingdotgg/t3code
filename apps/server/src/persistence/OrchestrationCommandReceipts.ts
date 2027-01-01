import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  toPersistenceSqlError,
  type OrchestrationCommandReceiptRepositoryError,
} from "./Errors.ts";

export const OrchestrationCommandReceipt = Schema.Struct({
  commandId: CommandId,
  aggregateKind: Schema.Literals(["project", "thread"]),
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  commandType: Schema.String,
  acceptedAt: IsoDateTime,
  resultSequence: NonNegativeInt,
  status: Schema.Literals(["accepted", "rejected"]),
  error: Schema.NullOr(Schema.String),
});
export type OrchestrationCommandReceipt = typeof OrchestrationCommandReceipt.Type;

export const GetByCommandIdInput = Schema.Struct({
  commandId: CommandId,
});
export type GetByCommandIdInput = typeof GetByCommandIdInput.Type;

export class OrchestrationCommandReceiptRepository extends Context.Service<
  OrchestrationCommandReceiptRepository,
  {
    readonly insertIfAbsent: (
      receipt: OrchestrationCommandReceipt,
    ) => Effect.Effect<boolean, OrchestrationCommandReceiptRepositoryError>;

    readonly upsert: (
      receipt: OrchestrationCommandReceipt,
    ) => Effect.Effect<void, OrchestrationCommandReceiptRepositoryError>;

    readonly prepareUpsert: (receipt: OrchestrationCommandReceipt) => Statement.Statement<unknown>;

    /**
     * Statements around a command's writes, sent as one transaction: `reserve` fails with a
     * constraint error when the id is taken, `settle` stores the newest event's sequence.
     */
    readonly prepareCommit: (receipt: OrchestrationCommandReceipt) => {
      readonly reserve: Statement.Statement<unknown>;
      readonly settle: Statement.Statement<unknown>;
    };

    readonly getByCommandId: (
      input: GetByCommandIdInput,
    ) => Effect.Effect<
      Option.Option<OrchestrationCommandReceipt>,
      OrchestrationCommandReceiptRepositoryError
    >;

    readonly recordDispatchAttempt: (input: {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
      readonly commandType: string;
      readonly updatedAt: IsoDateTime;
    }) => Effect.Effect<number, OrchestrationCommandReceiptRepositoryError>;

    readonly releaseDispatchAttempt: (
      input: GetByCommandIdInput,
    ) => Effect.Effect<void, OrchestrationCommandReceiptRepositoryError>;
  }
>()("t3/persistence/OrchestrationCommandReceipts/OrchestrationCommandReceiptRepository") {}

const makeOrchestrationCommandReceiptRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const insertReceipt = (receipt: typeof OrchestrationCommandReceipt.Encoded) => sql`
    INSERT INTO orchestration_command_receipts (
      command_id,
      aggregate_kind,
      aggregate_id,
      command_type,
      accepted_at,
      result_sequence,
      status,
      error
    )
    VALUES (
      ${receipt.commandId},
      ${receipt.aggregateKind},
      ${receipt.aggregateId},
      ${receipt.commandType},
      ${receipt.acceptedAt},
      ${receipt.resultSequence},
      ${receipt.status},
      ${receipt.error}
    )
  `;
  const prepareUpsert = (receipt: typeof OrchestrationCommandReceipt.Encoded) => sql`
    ${insertReceipt(receipt)}
    ON CONFLICT (command_id)
    DO UPDATE SET
      aggregate_kind = excluded.aggregate_kind,
      aggregate_id = excluded.aggregate_id,
      command_type = excluded.command_type,
      accepted_at = excluded.accepted_at,
      result_sequence = excluded.result_sequence,
      status = excluded.status,
      error = excluded.error
  `;
  const upsertReceiptRow = SqlSchema.void({
    Request: OrchestrationCommandReceipt,
    execute: prepareUpsert,
  });

  const findReceiptByCommandId = SqlSchema.findOneOption({
    Request: GetByCommandIdInput,
    Result: OrchestrationCommandReceipt,
    execute: ({ commandId }) =>
      sql`
        SELECT
          command_id AS "commandId",
          aggregate_kind AS "aggregateKind",
          aggregate_id AS "aggregateId",
          command_type AS "commandType",
          accepted_at AS "acceptedAt",
          result_sequence AS "resultSequence",
          status,
          error
        FROM orchestration_command_receipts
        WHERE command_id = ${commandId}
      `,
  });

  const upsert: OrchestrationCommandReceiptRepository["Service"]["upsert"] = (receipt) =>
    upsertReceiptRow(receipt).pipe(
      Effect.mapError(toPersistenceSqlError("OrchestrationCommandReceiptRepository.upsert:query")),
    );

  const insertIfAbsent: OrchestrationCommandReceiptRepository["Service"]["insertIfAbsent"] = (
    receipt,
  ) =>
    sql<{ readonly command_id: string }>`
      ${insertReceipt(receipt)}
      ON CONFLICT(command_id) DO NOTHING
      RETURNING command_id
    `.pipe(
      Effect.map((rows) => rows.length === 1),
      Effect.mapError(
        toPersistenceSqlError("OrchestrationCommandReceiptRepository.insertIfAbsent:query"),
      ),
    );

  const getByCommandId: OrchestrationCommandReceiptRepository["Service"]["getByCommandId"] = (
    input,
  ) =>
    findReceiptByCommandId(input).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        toPersistenceSqlError("OrchestrationCommandReceiptRepository.getByCommandId:query"),
      ),
    );

  const prepareCommit: OrchestrationCommandReceiptRepository["Service"]["prepareCommit"] = (
    receipt,
  ) => ({
    reserve: insertReceipt(receipt),
    settle: sql`
      UPDATE orchestration_command_receipts
      SET result_sequence = (SELECT MAX(sequence) FROM orchestration_events)
      WHERE command_id = ${receipt.commandId}
    `,
  });

  const recordDispatchAttempt: OrchestrationCommandReceiptRepository["Service"]["recordDispatchAttempt"] =
    (input) =>
      sql<{ readonly attempt_count: number }>`
        INSERT INTO orchestration_command_dispatch_attempts (
          command_id, thread_id, command_type, attempt_count, updated_at
        )
        VALUES (${input.commandId}, ${input.threadId}, ${input.commandType}, 1, ${input.updatedAt})
        ON CONFLICT(command_id) DO UPDATE SET
          attempt_count = attempt_count + 1,
          updated_at = excluded.updated_at
        RETURNING attempt_count
      `.pipe(
        Effect.map((rows) => rows[0]?.attempt_count ?? 1),
        Effect.mapError(
          toPersistenceSqlError(
            "OrchestrationCommandReceiptRepository.recordDispatchAttempt:query",
          ),
        ),
      );

  const releaseDispatchAttempt: OrchestrationCommandReceiptRepository["Service"]["releaseDispatchAttempt"] =
    ({ commandId }) =>
      sql`
        DELETE FROM orchestration_command_dispatch_attempts
        WHERE command_id = ${commandId}
          AND (
            attempt_count <= 1
            OR EXISTS (
              SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${commandId}
            )
          )
      `.pipe(
        Effect.andThen(sql`
          UPDATE orchestration_command_dispatch_attempts
          SET attempt_count = attempt_count - 1
          WHERE command_id = ${commandId}
        `),
        Effect.asVoid,
        Effect.mapError(
          toPersistenceSqlError(
            "OrchestrationCommandReceiptRepository.releaseDispatchAttempt:query",
          ),
        ),
      );

  return {
    insertIfAbsent,
    upsert,
    prepareUpsert,
    prepareCommit,
    getByCommandId,
    recordDispatchAttempt,
    releaseDispatchAttempt,
  } satisfies OrchestrationCommandReceiptRepository["Service"];
});

export const layer = Layer.effect(
  OrchestrationCommandReceiptRepository,
  makeOrchestrationCommandReceiptRepository,
);
