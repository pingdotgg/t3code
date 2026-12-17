import * as Schema from "effect/Schema";

const id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255));
const offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const item = Schema.Struct({ id, name, directory: Schema.Boolean });
export type SharedProjectItem = typeof item.Type;
export const ProjectPacket = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("share"), root: Schema.NullOr(item) }),
  Schema.Struct({ kind: Schema.Literal("get"), request: id, id, offset }),
  Schema.Struct({
    kind: Schema.Literal("list"),
    request: id,
    items: Schema.Array(item).check(Schema.isMaxLength(24)),
    more: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("data"),
    request: id,
    size: offset,
    modified: Schema.Number,
    data: Schema.String.check(Schema.isMaxLength(44000)),
  }),
  Schema.Struct({ kind: Schema.Literal("error"), request: id }),
]);
export type ProjectPacket = typeof ProjectPacket.Type;

export const ProjectSyncPacket = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("start"),
    folder: Schema.optionalKey(Schema.Boolean),
    id,
    files: Schema.Array(Schema.Struct({ name, hash: id })).check(Schema.isMaxLength(20)),
  }),
  Schema.Struct({ kind: Schema.Literal("stop"), id, conflict: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("edit"),
    offset: Schema.optionalKey(offset),
    more: Schema.optionalKey(Schema.Boolean),
    id,
    target: id,
    name,
    base: id,
    data: Schema.String.check(Schema.isMaxLength(44000)),
  }),
]);
export type ProjectSyncPacket = typeof ProjectSyncPacket.Type;
