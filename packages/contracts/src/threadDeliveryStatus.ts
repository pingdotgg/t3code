import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId } from "./baseSchemas.ts";

export const ThreadDeliveryStatusFlags = Schema.Struct({
  merged: Schema.Boolean,
  deployed: Schema.Boolean,
  inReview: Schema.Boolean,
  awaitingCommit: Schema.Boolean,
  awaitingPush: Schema.Boolean,
  awaitingMerge: Schema.Boolean,
});
export type ThreadDeliveryStatusFlags = typeof ThreadDeliveryStatusFlags.Type;

export const ThreadDeliveryStatus = Schema.Struct({
  ...ThreadDeliveryStatusFlags.fields,
  messageId: MessageId,
  evaluatedAt: IsoDateTime,
});
export type ThreadDeliveryStatus = typeof ThreadDeliveryStatus.Type;

export function hasAnyThreadDeliveryStatus<T extends ThreadDeliveryStatusFlags>(
  status: T | null | undefined,
): status is T {
  return (
    status != null &&
    (status.merged ||
      status.deployed ||
      status.inReview ||
      status.awaitingCommit ||
      status.awaitingPush ||
      status.awaitingMerge)
  );
}
