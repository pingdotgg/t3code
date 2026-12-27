// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- standalone Node relay with an injected event clock
import * as NodeCrypto from "node:crypto";

import { FeishuId, type FeishuInbound } from "@t3tools/contracts/pipelineFeishuProtocol";
import * as Schema from "effect/Schema";

const Event = Schema.Struct({
  app_id: Schema.optionalKey(FeishuId),
  tenant_key: Schema.optionalKey(FeishuId),
  sender: Schema.Struct({
    sender_type: Schema.Literal("user"),
    tenant_key: Schema.optionalKey(FeishuId),
    sender_id: Schema.Struct({
      open_id: FeishuId,
      union_id: Schema.optionalKey(FeishuId),
    }),
    name: Schema.optionalKey(Schema.String),
  }),
  message: Schema.Struct({
    message_id: FeishuId,
    chat_id: FeishuId,
    chat_type: Schema.Literals(["group", "p2p"]),
    message_type: Schema.Literals(["text", "post", "image"]),
    content: Schema.String.check(Schema.isMaxLength(128_000)),
    mentions: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          key: Schema.String,
          id: Schema.Struct({ open_id: Schema.optionalKey(FeishuId) }),
        }),
      ),
    ),
  }),
});

const Text = Schema.fromJsonString(Schema.Struct({ text: Schema.String }));
const Image = Schema.fromJsonString(Schema.Struct({ image_key: FeishuId }));
const PostNode = Schema.Struct({
  tag: Schema.String,
  text: Schema.optionalKey(Schema.String),
  image_key: Schema.optionalKey(FeishuId),
  user_id: Schema.optionalKey(Schema.String),
});
const Post = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  content: Schema.Array(Schema.Array(PostNode)),
});
const decodeEvent = Schema.decodeUnknownOption(Event);
const decodeText = Schema.decodeUnknownOption(Text);
const decodeImage = Schema.decodeUnknownOption(Image);
const decodePost = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Post, Schema.Record(Schema.String, Post)])),
);
const isPost = Schema.is(Post);
const digits = "0123456789";
const word = digits + "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_";
const mentionPrefix = "@_user_";

export interface FeishuIntakeRules {
  readonly botOpenId: string;
  readonly appId?: string;
  readonly tenantKey?: string;
  readonly ownerUnionId?: string;
  readonly allowlistOnly?: boolean;
  readonly allowedChatIds?: readonly string[];
  readonly noMentionChatIds?: readonly string[];
}

function stripMention(text: string, keys: ReadonlySet<string>) {
  let cursor = 0;
  let output = "";
  let matched = false;
  for (;;) {
    const start = text.indexOf(mentionPrefix, cursor);
    if (start < 0) return { text: (output + text.slice(cursor)).trim(), matched };
    let end = start + mentionPrefix.length;
    while (end < text.length && digits.includes(text.charAt(end))) end++;
    const next = text[end];
    const token = text.slice(start, end);
    if (token !== mentionPrefix && (!next || !word.includes(next)) && keys.has(token)) {
      output += text.slice(cursor, start);
      matched = true;
    } else {
      output += text.slice(cursor, end);
    }
    cursor = end;
  }
}

export function parseInbound(
  raw: unknown,
  rules: FeishuIntakeRules,
  now: number,
): FeishuInbound | undefined {
  const parsed = decodeEvent(raw);
  if (parsed._tag === "None") return;
  const { message, sender, app_id, tenant_key } = parsed.value;
  if (rules.appId && app_id && app_id !== rules.appId) return;
  if (rules.tenantKey && (tenant_key !== rules.tenantKey || sender.tenant_key !== rules.tenantKey))
    return;

  const chatId = message.chat_id;
  const isGroup = message.chat_type === "group";
  if (
    rules.allowlistOnly &&
    (isGroup
      ? !rules.allowedChatIds?.includes(chatId)
      : !rules.ownerUnionId || rules.ownerUnionId !== sender.sender_id.union_id)
  )
    return;

  const botKeys = new Set(
    message.mentions?.filter(({ id }) => id.open_id === rules.botOpenId).map(({ key }) => key),
  );
  const requiresMention = isGroup && !rules.noMentionChatIds?.includes(chatId);
  let imageKeys: readonly string[] = [];
  let text = "";
  let addressed = false;
  switch (message.message_type) {
    case "text": {
      const content = decodeText(message.content);
      if (content._tag === "None") return;
      const stripped = stripMention(content.value.text, botKeys);
      text = stripped.text;
      addressed = stripped.matched;
      break;
    }
    case "post": {
      const content = decodePost(message.content);
      if (content._tag === "None") return;
      const post = isPost(content.value) ? content.value : Object.values(content.value)[0];
      if (!post) return;
      const nodes = post.content.flat();
      addressed = nodes.some(
        (node) =>
          node.tag === "at" &&
          node.user_id !== undefined &&
          (node.user_id === rules.botOpenId || botKeys.has(node.user_id)),
      );
      imageKeys = nodes.flatMap((node) =>
        node.tag === "img" && node.image_key ? [node.image_key] : [],
      );
      const lines = post.content.map((line) =>
        line
          .map((node) => (node.tag === "text" || node.tag === "a" ? (node.text ?? "") : " "))
          .join(""),
      );
      const stripped = stripMention([post.title ?? "", ...lines].join("\n"), botKeys);
      text = stripped.text;
      addressed ||= stripped.matched || botKeys.size > 0;
      break;
    }
    case "image": {
      const content = decodeImage(message.content);
      if (content._tag === "None") return;
      imageKeys = [content.value.image_key];
      addressed = botKeys.size > 0;
      break;
    }
  }
  if ((requiresMention && !addressed) || (!text && imageKeys.length === 0)) return;
  return {
    id: "fsh_" + hash(message.message_id).slice(0, 32),
    messageId: message.message_id,
    chatId,
    chatType: message.chat_type,
    senderId: sender.sender_id.open_id,
    senderName: sender.name?.trim().slice(0, 200) || null,
    text: text.slice(0, 16_000),
    attachments: [...new Set(imageKeys)].slice(0, 8).map((imageKey, index) => ({
      imageKey,
      name: `screenshot-${index + 1}`,
    })),
    createdAt: new Date(now).toISOString(),
  };
}

export const hash = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

export function* replyChunks(text: string, key: string) {
  const chars = Array.from(text.replace(/<at(?![\w])/gi, "＜at"));
  for (let offset = 0; offset < chars.length; offset += 3000) {
    yield {
      text: chars.slice(offset, offset + 3000).join(""),
      uuid: hash(`${key}/${offset}`).slice(0, 40),
    };
  }
}
