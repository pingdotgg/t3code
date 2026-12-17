import * as Schema from "effect/Schema";

const id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255));
const offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const item = Schema.Struct({ id, name, directory: Schema.Boolean });
export type SharedProjectItem = typeof item.Type;
const timestamp = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 86400 }));
const render = Schema.Struct({
  kind: Schema.Literal("render"),
  request: id,
  id,
  size: offset,
  modified: Schema.Number,
  start: timestamp,
  end: timestamp,
  format: Schema.Literals(["16:9", "9:16", "1:1"]),
  mute: Schema.Boolean,
  editorAvailable: Schema.optionalKey(Schema.Boolean),
});
const renderProgress = {
  request: id,
  phase: Schema.Literals(["review", "rendering", "done", "failed", "declined"]),
  percent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
};
export const ProjectPacket = Schema.Union([
  render,
  Schema.Struct({
    kind: Schema.Literal("renderStatus"),
    ...renderProgress,
    delegated: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ kind: Schema.Literal("editorProgress"), ...renderProgress }),
  Schema.Struct({ kind: Schema.Literal("cancelRender"), request: id }),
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

const participant = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const deviceKey = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const message = {
  author: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  prompt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
  turn: Schema.optionalKey(
    Schema.Struct({
      id,
      reply: Schema.String.check(Schema.isMaxLength(8192)),
      state: Schema.Literals(["live", "done", "stopped"]),
    }),
  ),
};
export const RoomPacket = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("typing"), active: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("presence"),
    people: Schema.Array(
      Schema.Struct({
        member: participant,
        deviceKey,
        viewer: Schema.Boolean,
        typing: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({ kind: Schema.Literal("submit"), ...message }),
  Schema.Struct({
    kind: Schema.Literal("post"),
    member: participant,
    sequence: participant,
    deviceKey: Schema.optionalKey(deviceKey),
    ...message,
  }),
  Schema.Struct({
    kind: Schema.Literal("membership"),
    member: participant,
    viewer: Schema.Boolean,
    count: participant,
  }),
]);
export type RoomPacket = typeof RoomPacket.Type;
