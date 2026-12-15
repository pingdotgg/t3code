import type * as s3tables from "@distilled.cloud/aws/s3tables";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Table } from "./Table.ts";

/**
 * `PutRows` request with `tableARN` injected from the bound {@link Table}.
 */
export interface PutRowsRequest extends Omit<s3tables.PutRowsRequest, "tableARN"> {}

/**
 * Runtime binding for the `PutRows` operation: write rows straight into the
 * bound Iceberg {@link Table}. The service checks each row against the
 * table's schema, writes the Parquet files and commits them, usually within
 * a minute. There is no `s3tables:PutRows` IAM action; the binding grants
 * `s3tables:GetTableData`, `s3tables:PutTableData`,
 * `s3tables:GetTableMetadataLocation` and
 * `s3tables:UpdateTableMetadataLocation` on the table ARN.
 *
 * A request carries up to 50 MiB and 500,000 rows, as newline-delimited
 * JSON or one Avro Object Container File. Provide the implementation with
 * `Effect.provide(AWS.S3Tables.PutRowsHttp)`.
 * ### Writing Rows
 * **Example:** Append rows as newline-delimited JSON
 * ```typescript
 * const putRows = yield* AWS.S3Tables.PutRows(table);
 *
 * const { acceptedRows } = yield* putRows({
 *   payloadFormat: "JSON",
 *   payload: new TextEncoder().encode(
 *     events.map((event) => JSON.stringify(event)).join("\n"),
 *   ),
 * });
 * ```
 *
 * @binding
 */
export interface PutRows extends Binding.Service<
  PutRows,
  "AWS.S3Tables.PutRows",
  (
    table: Table,
  ) => Effect.Effect<
    (
      request: PutRowsRequest,
    ) => Effect.Effect<s3tables.PutRowsResponse, s3tables.PutRowsError, RuntimeContext>
  >
> {}
export const PutRows = Binding.Service<PutRows>("AWS.S3Tables.PutRows");
