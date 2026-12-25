import * as Schema from "effect/Schema";

import { DecisionItemId } from "./decisionQueue.ts";

/** What a T4 notice in a chat lets its reader do. A client that does not know it shows the text. */
export const T4NoticeAction = Schema.Union([
  /** Connect a service the agent needs, by its id in `CONNECTOR_SERVICES`. */
  Schema.TaggedStruct("connect", { service: Schema.String }),
  /** Approve or decline what the agent asked T4 to do. */
  Schema.TaggedStruct("decide", { decisionId: DecisionItemId }),
]);
export type T4NoticeAction = typeof T4NoticeAction.Type;
