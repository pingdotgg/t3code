import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";
export const MediaTicketId = Schema.String.check(Schema.isUUID());
export const MediaCut = Schema.Struct({
  start: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 86400 })),
  end: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 86400 })),
  format: Schema.Literals(["16:9", "9:16", "1:1"]),
  mute: Schema.Boolean,
});
export type MediaCut = typeof MediaCut.Type;
const key = { threadId: ThreadId, ticket: MediaTicketId, token: MediaTicketId };
export const MediaTicketCommand = Schema.Union([
  Schema.Struct({
    ...key,
    action: Schema.Literal("grant"),
    duration: Schema.Number.check(Schema.isBetween({ minimum: 0.001, maximum: 86400 })),
  }),
  Schema.Struct({ ...key, action: Schema.Literal("poll") }),
  Schema.Struct({
    ...key,
    action: Schema.Literal("finish"),
    phase: Schema.Literals(["canceled", "expired", "done", "failed", "declined"]),
  }),
]);
export const MediaTicketResult = Schema.Struct({ cut: Schema.optionalKey(MediaCut) });
export const MediaTicketStatus = Schema.Struct({ duration: Schema.Number, phase: Schema.String });
