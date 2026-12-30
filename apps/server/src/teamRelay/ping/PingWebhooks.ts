import { randomBytes, bytesToHex } from "@noble/hashes/utils";
import { sha256 } from "@noble/hashes/sha2";
import * as Mac from "effect/crypto/Mac";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { PingWebhookInput, PingWebhookResult } from "@t3tools/contracts/pingAdmin";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import * as ManagedLimits from "../../policy/managedLimits.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { TeamRelay } from "../TeamRelay.ts";
import { TeamRelayChat } from "../TeamRelayChat.ts";
import { KIND, signEvent, boundedPostText } from "../nostr.ts";
import { pingDisabled } from "./PingEmoji.ts";

export const PREFIX = "ping-";
const isMinted = Schema.is(Schema.Struct({ hookUrl: Schema.String }));
const textObject = Schema.Struct({ text: Schema.String, type: Schema.optionalKey(Schema.String) });
const block = Schema.Struct({
  type: Schema.String,
  text: Schema.optionalKey(textObject),
  fields: Schema.optionalKey(Schema.Array(textObject)),
  elements: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});
const decodePayload = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      text: Schema.optionalKey(Schema.String),
      blocks: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    }),
  ),
);

const unescapeSlack = (value: string) =>
  value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const plain = (value: string) => value.replace(/[\\\x60*_[\]~<>]/g, "\\$&");

// Slack uses single delimiters and angle-bracket links. Leave literal code alone.
function mrkdwn(value: string) {
  return value
    .split(/(\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]*\x60)/g)
    .map((part, index) => {
      if (index % 2) return part;
      return part
        .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "**$1**")
        .replace(/(?<!~)~([^~\n]+)~(?!~)/g, "~~$1~~")
        .replace(
          /<((?:https?:\/\/|mailto:)[^\s<>|]+)(?:\|([^<>]*))?>/g,
          (_, url: string, label?: string) =>
            label
              ? "[" + plain(label) + "](" + url.replaceAll("(", "%28").replaceAll(")", "%29") + ")"
              : "<" + url + ">",
        );
    })
    .map(unescapeSlack)
    .join("");
}

const renderText = (item: typeof textObject.Type) =>
  item.type === "plain_text" ? plain(unescapeSlack(item.text)) : mrkdwn(item.text);

function webhookText(body: string) {
  const result = decodePayload(body);
  if (result._tag === "None") return "";
  const { text, blocks } = result.value;
  const lines = blocks?.filter(Schema.is(block)).flatMap((b) => {
    switch (b.type) {
      case "divider":
        return ["---"];
      case "context":
        return b.elements?.filter(Schema.is(textObject)).map(renderText) ?? [];
      case "header":
      case "section":
        return [b.text, ...(b.fields ?? [])].flatMap((f) => (f ? [renderText(f)] : []));
      default:
        return [];
    }
  });
  return lines?.filter(Boolean).join("\n\n").trim() || mrkdwn(text?.trim() ?? "");
}

const Hook = Schema.Struct({
  groupId: Schema.String,
  id: Schema.String,
  digest: Schema.String,
  createdAt: Schema.Number,
  lastUsed: Schema.NullOr(Schema.Number),
});
type Hook = typeof Hook.Type;
const store = Schema.fromJsonString(Schema.Array(Hook));
const decode = Schema.decodeOption(store);
const encode = Schema.encodeSync(store);
const digest = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));
const failed = () =>
  new TeamRelayError({
    reason: "failed",
    detail: "Couldn't access this computer's Ping webhooks.",
  });
const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });

export class PingWebhooks extends Context.Service<
  PingWebhooks,
  {
    readonly enabled: Effect.Effect<boolean>;
    readonly manage: (input: PingWebhookInput) => Effect.Effect<PingWebhookResult, TeamRelayError>;
    readonly deliver: (
      id: string,
      token: string,
      body: string,
    ) => Effect.Effect<"accepted" | "missing" | "invalid", TeamRelayError>;
  }
>()("t3/teamRelay/ping/PingWebhooks") {}

export const layer = Layer.effect(
  PingWebhooks,
  Effect.gen(function* () {
    const relay = yield* TeamRelay;
    const chat = yield* TeamRelayChat;
    const secrets = yield* ServerSecretStore;
    const environment = yield* ServerEnvironmentIdentity;
    const settings = yield* ServerSettingsService;
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const lock = yield* Semaphore.make(1);
    const open = Effect.fn("PingWebhooks.open")(function* (online: boolean) {
      const config = yield* settings.getSettings.pipe(Effect.mapError(failed));
      if (!config.pingFeatures.webhooks) return yield* pingDisabled();
      if (
        online &&
        (!config.teamRelayRemoteAccess ||
          !ManagedLimits.allowsConnect(policy) ||
          ManagedPolicy.deniedBy(policy, "webhookTasks") !== undefined)
      )
        return yield* refused("Enable the tunnel on this computer to receive webhooks.");
      const { url, pubkey, secretKey } = yield* relay.credentials;
      const name = "ping-webhooks-" + digest(url + "|" + pubkey);
      const saved = yield* secrets.get(name).pipe(Effect.mapError(failed));
      const result = decode(saved._tag === "Some" ? Buffer.from(saved.value).toString() : "[]");
      if (result._tag === "None") return yield* failed();
      const save = (hooks: ReadonlyArray<Hook>) =>
        secrets.set(name, Buffer.from(encode(hooks))).pipe(Effect.mapError(failed));
      return { hooks: result.value, save, pubkey, secretKey };
    });

    const manage = Effect.fn("PingWebhooks.manage")(function* (input: PingWebhookInput) {
      const { hooks, save, secretKey, pubkey } = yield* open(input._tag === "create");
      let next = hooks;
      let hookUrl: string | undefined;
      if (input._tag === "create") {
        const view = yield* chat.overview;
        const channel = view.channels.find((c) => c.groupId === input.groupId);
        if (view.me !== pubkey || !channel?.member || !["public", "private"].includes(channel.kind))
          return yield* refused("Choose a channel you've joined.");
        if (
          channel.webhookRestriction === "admins" ||
          (channel.posting === "admins" && !channel.admin)
        )
          return yield* refused(
            "Only channel admins can post here, so you can't create a webhook.",
          );
        if (channel.archived || channel.webhookRestriction === "archived")
          return yield* refused("You can't create a webhook in an archived channel.");
        const environmentId = yield* environment.getEnvironmentId;
        const id = PREFIX + bytesToHex(randomBytes(12));
        const token = bytesToHex(randomBytes(32));
        const response = yield* relay.call(
          "teamrelay.minttunnelhook",
          [environmentId, `/api/hooks/${id}/${token}`],
          secretKey,
        );
        if (!isMinted(response)) return yield* refused("The relay didn't return a webhook URL.");
        hookUrl = response.hookUrl;
        next = [
          ...hooks,
          {
            id,
            digest: digest(token),
            groupId: input.groupId,
            createdAt: yield* Clock.currentTimeMillis,
            lastUsed: null,
          },
        ];
      } else if (input._tag === "revoke") {
        next = hooks.filter((h) => h.id !== input.id || h.groupId !== input.groupId);
      }
      if (next !== hooks) yield* save(next);
      return {
        hooks: next
          .filter((h) => h.groupId === input.groupId)
          .map(({ id, createdAt, lastUsed }) => ({ id, createdAt, lastUsed })),
        ...(hookUrl ? { hookUrl } : {}),
      };
    }, lock.withPermits(1));

    const deliver = Effect.fn("PingWebhooks.deliver")(function* (
      id: string,
      token: string,
      body: string,
    ) {
      const { hooks, save, pubkey } = yield* open(true);
      const hook = hooks.find((h) => h.id === id);
      if (!hook || !Mac.timingSafeEqual(Buffer.from(hook.digest), Buffer.from(digest(token))))
        return "missing" as const;
      const text = webhookText(body);
      if (!text) return "invalid" as const;
      const s = yield* chat.personSession;
      if (s.me !== pubkey) return "missing" as const;
      const now = yield* Clock.currentTimeMillis;
      const event = signEvent(s.secretKey, {
        kind: KIND.chat,
        tags: [
          ["h", hook.groupId],
          ["webhook", id],
          ["nonce", bytesToHex(randomBytes(12))],
        ],
        content: boundedPostText(`**Webhook** · ${text}`),
        created_at: Math.floor(now / 1000),
      });
      yield* s.connection.publish(event);
      // The relay already accepted the post. A failed timestamp write must not invite a retry.
      yield* save(hooks.map((h) => (h === hook ? { ...h, lastUsed: now } : h))).pipe(Effect.ignore);
      return "accepted" as const;
    }, lock.withPermits(1));
    const enabled = settings.getSettings.pipe(
      Effect.map((s) => s.pingFeatures.webhooks),
      Effect.orElseSucceed(() => false),
    );
    return PingWebhooks.of({ enabled, manage, deliver });
  }),
);
