import * as Schema from "effect/Schema";

export const FEISHU_RELAY_WS_PATH = "/api/feishu-relay/ws";
export const FEISHU_RELAY_HEALTH_PATH = "/healthz";
export const FEISHU_RELAY_MAX_FRAME = 256 * 1024;

export const FeishuId = Schema.String.check(Schema.isPattern(/^[\w-]{1,160}$/));
export const FeishuTicketId = Schema.String.check(Schema.isPattern(/^fsh_[a-f0-9]{32}$/));
const FeishuText = Schema.String.check(Schema.isMaxLength(16_000));
const ReplyText = FeishuText.check(Schema.isMinLength(1));
const DedupeKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const FeishuAttachment = Schema.Struct({
  imageKey: FeishuId,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  url: Schema.optionalKey(
    Schema.String.check(
      Schema.isMaxLength(2048),
      Schema.makeFilter((text) => {
        try {
          const url = new URL(text);
          return url.protocol === "https:" && !url.username && !url.password;
        } catch {
          return false;
        }
      }),
    ),
  ),
});
export type FeishuAttachment = typeof FeishuAttachment.Type;
export const FeishuAttachments = Schema.Array(FeishuAttachment).check(Schema.isMaxLength(8));

export const FeishuInbound = Schema.Struct({
  id: FeishuTicketId,
  messageId: FeishuId,
  chatId: FeishuId,
  chatType: Schema.Literals(["group", "p2p"]),
  senderId: FeishuId,
  senderName: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
  text: FeishuText,
  attachments: FeishuAttachments,
  createdAt: Schema.String,
});
export type FeishuInbound = typeof FeishuInbound.Type;

export const FeishuNotification = Schema.Struct({
  chatId: Schema.optionalKey(FeishuId),
  unionId: Schema.optionalKey(FeishuId),
  text: ReplyText,
  dedupeKey: DedupeKey,
});
export type FeishuNotification = typeof FeishuNotification.Type;

const ReplyTarget = {
  ticketId: FeishuTicketId,
  messageId: FeishuId,
};
export const FeishuMacFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("feishu.reply"),
    ...ReplyTarget,
    replyText: ReplyText,
    replyInThread: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("feishu.received"), ...ReplyTarget }),
  Schema.Struct({ type: Schema.Literal("feishu.notify"), ...FeishuNotification.fields }),
]);
export type FeishuMacFrame = typeof FeishuMacFrame.Type;

export const FeishuRelayFrame = Schema.Union([
  Schema.Struct({ type: Schema.Literal("feishu.inbound"), item: FeishuInbound }),
  Schema.Struct({ type: Schema.Literal("feishu.status"), queuedCount: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("feishu.notify.result"),
    dedupeKey: DedupeKey,
    ok: Schema.Boolean,
  }),
]);
export type FeishuRelayFrame = typeof FeishuRelayFrame.Type;
