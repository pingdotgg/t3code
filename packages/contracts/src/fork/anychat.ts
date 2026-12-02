import * as Schema from "effect/Schema";

/**
 * Tag that marks a Chat thread whose conversation lives in an `anychat-web` server instead of T3.
 * Only `thread.create` sets this tag; it cannot be added, removed, or copied to a fork after
 * creation.
 */
export const ANYCHAT_THREAD_TAG = "t3:anychat";

/** Route prefix on the T3 server for Chat thread status and the `/v1` proxy endpoints. */
export const ANYCHAT_ROUTE_PREFIX = "/api/anychat";

/** Returns true when `thread` carries the Chat thread tag. */
export const isAnychatThread = (
  thread: { readonly tags?: ReadonlyArray<string> | undefined } | null | undefined,
): boolean => thread?.tags?.includes(ANYCHAT_THREAD_TAG) === true;

/** Extra `thread.create` command fields used to start a Chat thread. */
export const AnychatThreadCreateFields = {
  anychat: Schema.optional(Schema.Boolean),
};

/** Response schema for `/api/anychat/status` reporting whether Chat threads are enabled and which project they use. */
export const AnychatStatus = Schema.Struct({
  enabled: Schema.Boolean,
  project: Schema.String,
});
export type AnychatStatus = typeof AnychatStatus.Type;

/** Single message in a Chat thread returned by `anychat-web`. */
export const AnychatMessage = Schema.Struct({
  id: Schema.String,
  role: Schema.String,
  text: Schema.String,
  ts: Schema.String,
  reply_to: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Array(Schema.String)),
});
export type AnychatMessage = typeof AnychatMessage.Type;

/** Response schema returned by `GET` and `POST` on `.../threads/{key}/messages`. */
export const AnychatThreadPage = Schema.Struct({
  thread: Schema.Struct({
    key: Schema.String,
    title: Schema.String,
    status: Schema.String,
    busy: Schema.Boolean,
  }),
  messages: Schema.Array(AnychatMessage),
});
export type AnychatThreadPage = typeof AnychatThreadPage.Type;
