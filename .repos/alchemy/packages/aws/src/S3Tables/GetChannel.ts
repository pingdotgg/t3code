import type * as s3tables from "@distilled.cloud/aws/s3tables";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Table } from "./Table.ts";

/**
 * `GetChannel` request with `tableARN` injected from the bound {@link Table}.
 */
export interface GetChannelRequest extends Omit<s3tables.GetChannelRequest, "tableARN"> {}

/**
 * Runtime binding for the `GetChannel` operation (IAM action
 * `s3tables:GetChannel` on the table ARN): the state of the channel that
 * {@link PutRows} writes the bound {@link Table} through, how many rows it
 * still holds, and the error that blocks its commits when there is one.
 * The channel exists once `PutRows` has written to the table; before that
 * the call fails with the typed `NotFoundException`. Provide the
 * implementation with `Effect.provide(AWS.S3Tables.GetChannelHttp)`.
 * ### Reading a Channel
 * **Example:** Wait until every row is committed
 * ```typescript
 * const getChannel = yield* AWS.S3Tables.GetChannel(table);
 *
 * yield* getChannel().pipe(
 *   Effect.repeat({
 *     schedule: Schedule.spaced("5 seconds"),
 *     until: (channel) => channel.approximateNumberOfBufferedRows === 0,
 *     times: 24,
 *   }),
 * );
 * ```
 *
 * @binding
 */
export interface GetChannel extends Binding.Service<
  GetChannel,
  "AWS.S3Tables.GetChannel",
  (
    table: Table,
  ) => Effect.Effect<
    (
      request?: GetChannelRequest,
    ) => Effect.Effect<s3tables.GetChannelResponse, s3tables.GetChannelError, RuntimeContext>
  >
> {}
export const GetChannel = Binding.Service<GetChannel>("AWS.S3Tables.GetChannel");
