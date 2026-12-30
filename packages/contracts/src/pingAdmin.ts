import * as Schema from "effect/Schema";

const GroupId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const PingAudience = Schema.Literals(["everyone", "admins"]);
export const PingChannelRules = Schema.TaggedStruct("channelRules", {
  groupId: GroupId,
  posting: Schema.optionalKey(PingAudience),
  mentionAll: Schema.optionalKey(PingAudience),
});

export const PING_EMOJI_BYTES = 256 * 1024;
export const PingEmojiName = Schema.String.check(Schema.isPattern(/^[a-z0-9_+-]{2,32}$/));
export const PingEmojiMime = Schema.Literals([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
export const PingEmoji = Schema.Struct({
  name: PingEmojiName,
  mime: PingEmojiMime,
  sha256: Hex,
});
export type PingEmoji = typeof PingEmoji.Type;
export const PingSetEmoji = Schema.TaggedStruct("setEmoji", {
  name: PingEmojiName,
  image: Schema.NullOr(
    Schema.Struct({
      mime: PingEmojiMime,
      dataBase64: Schema.String.check(Schema.isMaxLength(4 * Math.ceil(PING_EMOJI_BYTES / 3))),
    }),
  ),
});

export const PingWebhookInput = Schema.Union([
  Schema.TaggedStruct("list", { groupId: GroupId }),
  Schema.TaggedStruct("create", { groupId: GroupId }),
  Schema.TaggedStruct("revoke", { groupId: GroupId, id: Schema.String }),
]);
export type PingWebhookInput = typeof PingWebhookInput.Type;
export const PingWebhookResult = Schema.Struct({
  hooks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      createdAt: Schema.Number,
      lastUsed: Schema.NullOr(Schema.Number),
    }),
  ),
  hookUrl: Schema.optionalKey(Schema.String),
});
export type PingWebhookResult = typeof PingWebhookResult.Type;

export const PingBotCommand = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z][a-z-]{0,31}$/)),
  args: Schema.String,
  help: Schema.String,
});
export const PingRegistration = Schema.Struct({ bot: Hex, commands: Schema.Array(PingBotCommand) });
export type PingRegistration = typeof PingRegistration.Type;
export const PingButton = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
  label: Schema.String.check(Schema.isPattern(/^[^\r\n]{1,80}$/)),
});
export type PingButton = typeof PingButton.Type;
export const PingBotAction = Schema.TaggedStruct("botAction", {
  groupId: GroupId,
  eventId: Hex,
  button: PingButton.fields.id,
});
export const PingRunCommand = Schema.TaggedStruct("botCommand", {
  groupId: GroupId,
  bot: Hex,
  content: Schema.String,
  rootId: Schema.optionalKey(Hex),
  mentions: Schema.optionalKey(Schema.Array(Hex)),
  alsoToChannel: Schema.optionalKey(Schema.Boolean),
});

/** A bot can end its reply with a single Ping JSON line. Other clients keep readable text. */
const decodeCard = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      buttons: Schema.optionalKey(Schema.Array(PingButton)),
      commands: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    }),
  ),
);
export function pingBotCard(text: string) {
  const line = text.lastIndexOf("\nping:");
  if (line < 1) return null;
  const card = decodeCard(text.slice(line + 6));
  if (card._tag === "None") return null;
  const { buttons, commands } = card.value;
  if (buttons && new Set(buttons.map((b) => b.id)).size !== buttons.length) return null;
  return {
    text: text.slice(0, line),
    buttons,
    commands: commands?.filter(Schema.is(PingBotCommand)),
  };
}
