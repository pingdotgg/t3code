import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** What a thread push announces: it waits on the user, or its run finished or failed. */
export const WebPushNotificationKind = Schema.Literals(["input", "completion"]);
export type WebPushNotificationKind = typeof WebPushNotificationKind.Type;

const Base64Url = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/));

export const WebPushSubscribeInput = Schema.Struct({
  /** The browser's push endpoint; the server only posts to https endpoints. */
  endpoint: Schema.String.check(Schema.isPattern(/^https:\/\//)),
  keys: Schema.Struct({ p256dh: Base64Url, auth: Base64Url }),
  /** Names the device in the server's list, such as the browser and platform. */
  label: TrimmedNonEmptyString,
  kinds: Schema.Array(WebPushNotificationKind),
});
export type WebPushSubscribeInput = typeof WebPushSubscribeInput.Type;

export const WebPushUnsubscribeInput = Schema.Struct({ endpoint: Schema.String });
export type WebPushUnsubscribeInput = typeof WebPushUnsubscribeInput.Type;

export const WebPushPublicKey = Schema.Struct({
  /** The VAPID public key, an uncompressed P-256 point in base64url: `applicationServerKey`. */
  publicKey: Base64Url,
});
export type WebPushPublicKey = typeof WebPushPublicKey.Type;

export const WebPushSubscriptionInfo = Schema.Struct({
  endpoint: Schema.String,
  label: Schema.String,
  kinds: Schema.Array(WebPushNotificationKind),
  createdAt: Schema.String,
  lastSuccessAt: Schema.NullOr(Schema.String),
  lastErrorAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type WebPushSubscriptionInfo = typeof WebPushSubscriptionInfo.Type;

export const WebPushSubscriptionList = Schema.Struct({
  subscriptions: Schema.Array(WebPushSubscriptionInfo),
});
export type WebPushSubscriptionList = typeof WebPushSubscriptionList.Type;

/** The decrypted push message the web app's service worker shows. */
export const WebPushMessage = Schema.Struct({
  version: Schema.Literal(1),
  kind: WebPushNotificationKind,
  environmentId: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  body: Schema.String,
  /** The thread's app path, relative to the web app's base. */
  path: Schema.String,
  /** Repeats for one thread replace each other on the device. */
  tag: Schema.String,
});
export type WebPushMessage = typeof WebPushMessage.Type;

export class WebPushError extends Schema.TaggedError<WebPushError>()("WebPushError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} push notifications.`;
  }
}
