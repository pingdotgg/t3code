import { ANYCHAT_THREAD_TAG, isAnychatThread } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

/** Configuration for the upstream `anychat-web` server. */
export interface AnychatConfig {
  /** Upstream `anychat-web` base URL without a trailing slash. */
  readonly url: string;
  /** Optional bearer token sent to `anychat-web`. */
  readonly token: string | undefined;
  /** Project key used on `anychat-web`. */
  readonly project: string;
}

/** Reads `anychat-web` settings from `T3CODE_ANYCHAT_*` environment variables, or returns null when `T3CODE_ANYCHAT_URL` is unset. */
export const anychatConfig = Effect.gen(function* () {
  const environment = yield* HostProcess.Environment;
  const url = environment.T3CODE_ANYCHAT_URL?.trim().replace(/\/+$/, "");
  if (!url) return null;
  return {
    url,
    token: environment.T3CODE_ANYCHAT_TOKEN?.trim() || undefined,
    project: environment.T3CODE_ANYCHAT_PROJECT?.trim() || "t3",
  } satisfies AnychatConfig;
});

/** Returns a rejection message when `thread.create` requests a Chat thread while Chat threads are off, or null otherwise. */
export const anychatCreateRejection = Effect.fn("anychat.createRejection")(function* (command: {
  readonly anychat?: boolean | undefined;
}) {
  if (command.anychat !== true) return null;
  return (yield* anychatConfig) === null
    ? "Chat threads are off on this server because T3CODE_ANYCHAT_URL is not set."
    : null;
});

/** Returns the initial tags for a new thread, adding the Chat thread tag when `command.anychat` is true. */
export const anychatCreatedTags = (command: {
  readonly anychat?: boolean | undefined;
}): { readonly tags?: ReadonlyArray<string> } =>
  command.anychat === true ? { tags: [ANYCHAT_THREAD_TAG] } : {};

/** Returns a rejection message when `thread.tag.set` tries to change the reserved Chat thread tag, or null otherwise. */
export const reservedTagRejection = (tag: string): string | null =>
  tag === ANYCHAT_THREAD_TAG
    ? `The "${ANYCHAT_THREAD_TAG}" tag cannot be added or removed after a thread is created.`
    : null;

/**
 * Returns a rejection message when the mobile app sends to a Chat thread, or null otherwise. The
 * mobile app shows T3's timeline, not the `anychat-web` conversation, so its turns would split it.
 */
export const anychatMessageRejection = (
  thread: { readonly tags?: ReadonlyArray<string> | undefined },
  command: { readonly creationSource: string },
): string | null =>
  isAnychatThread(thread) && command.creationSource === "mobile"
    ? "Chat threads take messages from the web app only."
    : null;

/** Strips the Chat thread tag from a tag list so forks and side chats run as normal T3 threads. */
export const withoutAnychatTag = (
  tags: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined => tags?.filter((tag) => tag !== ANYCHAT_THREAD_TAG);
