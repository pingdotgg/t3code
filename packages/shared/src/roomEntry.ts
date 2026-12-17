import * as Schema from "effect/Schema";
export const Entry = Schema.Struct({
  author: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  prompt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
  reply: Schema.String.check(Schema.isMaxLength(65536)),
});
export type Entry = typeof Entry.Type;
export const json = Schema.fromJsonString(Entry);
export const pattern = /^[a-f0-9-]{36}\.turn\.json$/;
