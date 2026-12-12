import {
  compareSlackTs,
  slackConversationKey,
  SlackTs,
  type EnvironmentId,
  type SlackConversationRef,
  type SlackErrorReason,
  type SlackMessage,
  type SlackPerson,
  type SlackUserId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { mergeSlackMessages } from "./slackPresentation.logic";

export const SLACK_SENT_VISIBLE_MS = 3_000;
// How far Slack's clock may run behind this machine's when matching a message to a send.
const CLOCK_SKEW_MS = 5_000;

export interface SlackSendFailure {
  /** `forbidden`: this connection's grant may not send. */
  readonly reason: SlackErrorReason | "forbidden";
  readonly retryAfterSeconds: number | undefined;
}

export type SlackOutboxState = "sending" | "sent" | "failed" | "unconfirmed";

export interface SlackOutboxItem {
  readonly id: string;
  readonly text: string;
  readonly sentAt: number;
  /** The newest message the conversation had when this was sent; none at or before it is this send. */
  readonly afterTs?: SlackTs;
  readonly state: SlackOutboxState;
  readonly reason: SlackSendFailure | null;
  /** The server's copy, once it answered that the message was posted. */
  readonly message?: SlackMessage;
  readonly confirmedAt?: number;
}

type Items = ReadonlyArray<SlackOutboxItem>;

const outboxes = Atom.family((_key: string) =>
  Atom.make<Items>([]).pipe(Atom.keepAlive, Atom.withLabel("environment-data:slack:outbox")),
);

/** This client's unsent and just-sent messages; they outlive the reader but not a reload. */
export function slackOutbox(environmentId: EnvironmentId, conversation: SlackConversationRef) {
  return outboxes(`${environmentId}|${slackConversationKey(conversation)}`);
}

export function slackOutboxSend(
  items: Items,
  input: {
    readonly id: string;
    readonly text: string;
    readonly now: number;
    readonly newestTs?: SlackTs | undefined;
  },
): Items {
  const text = input.text.trim();
  if (text.length === 0) return items;
  const last = items.at(-1);
  const sentAt = last === undefined ? input.now : Math.max(input.now, last.sentAt + 1);
  return [
    ...items,
    {
      id: input.id,
      text,
      sentAt,
      ...(input.newestTs === undefined ? {} : { afterTs: input.newestTs }),
      state: "sending",
      reason: null,
    },
  ];
}

function replace(
  items: Items,
  id: string,
  from: ReadonlyArray<SlackOutboxState>,
  next: (item: SlackOutboxItem) => SlackOutboxItem,
): Items {
  const index = items.findIndex((item) => item.id === id && from.includes(item.state));
  if (index === -1) return items;
  return items.with(index, next(items[index]!));
}

export function slackOutboxSucceed(
  items: Items,
  id: string,
  message: SlackMessage,
  now: number,
): Items {
  return replace(items, id, ["sending"], (item) => ({
    ...item,
    state: "sent",
    reason: null,
    message,
    confirmedAt: now,
  }));
}

export function slackOutboxFail(items: Items, id: string, reason: SlackSendFailure): Items {
  return replace(items, id, ["sending"], (item) => ({ ...item, state: "failed", reason }));
}

export function slackOutboxUnconfirmed(items: Items, id: string): Items {
  return replace(items, id, ["sending"], (item) => ({
    ...item,
    state: "unconfirmed",
    reason: null,
  }));
}

/** Keeps the original send time, so the item stays in its place in the conversation by time. */
export function slackOutboxRetry(items: Items, id: string): Items {
  return replace(items, id, ["failed", "unconfirmed"], (item) => ({
    ...item,
    state: "sending",
    reason: null,
  }));
}

export function slackOutboxDiscard(items: Items, id: string): Items {
  const kept = items.filter(
    (item) => item.id !== id || (item.state !== "failed" && item.state !== "unconfirmed"),
  );
  return kept.length === items.length ? items : kept;
}

export type SlackSendOutcome =
  | { readonly state: "failed"; readonly reason: SlackSendFailure }
  | { readonly state: "unconfirmed" };

/**
 * Only an answer that says Slack refused the message counts as not sent. Anything else, such as
 * a dropped connection, may have reached Slack, so retrying it blindly could post twice.
 */
export function slackSendOutcome(failure: unknown): SlackSendOutcome {
  if (typeof failure === "object" && failure !== null && "_tag" in failure) {
    const error = failure as {
      readonly _tag: unknown;
      readonly reason?: SlackErrorReason;
      readonly retryAfterSeconds?: number;
    };
    if (error._tag === "SlackError" && error.reason !== undefined) {
      return {
        state: "failed",
        reason: { reason: error.reason, retryAfterSeconds: error.retryAfterSeconds },
      };
    }
    if (error._tag === "EnvironmentAuthorizationError") {
      return { state: "failed", reason: { reason: "forbidden", retryAfterSeconds: undefined } };
    }
  }
  return { state: "unconfirmed" };
}

function slackTsMs(ts: string): number {
  return Math.round(Number(ts) * 1000);
}

function slackTsAt(ms: number): SlackTs {
  return SlackTs.make(`${Math.floor(ms / 1000)}.${String((ms % 1000) * 1000).padStart(6, "0")}`);
}

const slackEntities: Record<string, string> = { amp: "&", lt: "<", gt: ">" };

const escapeSlack = (text: string) =>
  text.replace(/[&<>]/g, (char) => (char === "&" ? "&amp;" : char === "<" ? "&lt;" : "&gt;"));

// Slack stores a bare URL as `<url>` and may add a label; mentions, channels and `<!…>` stay.
function comparable(mrkdwn: string): string {
  return mrkdwn
    .replace(/<(?![@#!])([^>|]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/&(amp|lt|gt);/g, (_match, entity: string) => slackEntities[entity]!)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Drops what the conversation now shows: a sent item once its message is there and Sent has
 * shown, and an unconfirmed one once the viewer's message with the same text appears. Sending
 * items wait for the server's answer, and failed ones were refused, so neither is matched.
 */
export function reconcileSlackOutbox(
  items: Items,
  messages: ReadonlyArray<SlackMessage>,
  viewerId: SlackUserId | undefined,
  now: number,
): Items {
  if (items.length === 0) return items;
  const present = new Set(messages.map((message) => message.ts));
  const claimed = new Set<string>();
  for (const item of items) {
    if (item.message !== undefined) claimed.add(item.message.ts);
  }
  const kept = items.filter((item) => {
    if (item.state === "sent") {
      return (
        item.message === undefined ||
        !present.has(item.message.ts) ||
        now < (item.confirmedAt ?? 0) + SLACK_SENT_VISIBLE_MS
      );
    }
    if (item.state !== "unconfirmed" || viewerId === undefined) return true;
    const wanted = comparable(escapeSlack(item.text));
    const match = messages.find(
      (message) =>
        !claimed.has(message.ts) &&
        message.author?.id === viewerId &&
        slackTsMs(message.ts) >= item.sentAt - CLOCK_SKEW_MS &&
        (item.afterTs === undefined || compareSlackTs(message.ts, item.afterTs) > 0) &&
        comparable(message.text) === wanted,
    );
    if (match === undefined) return true;
    claimed.add(match.ts);
    return false;
  });
  return kept.length === items.length ? items : kept;
}

export function slackOutboxNextExpiry(items: Items): number | undefined {
  let next: number | undefined;
  for (const item of items) {
    if (item.state !== "sent" || item.confirmedAt === undefined) continue;
    const expiry = item.confirmedAt + SLACK_SENT_VISIBLE_MS;
    if (next === undefined || expiry < next) next = expiry;
  }
  return next;
}

/**
 * The conversation with the outbox placed in it by time, and each outbox message's delivery by `ts`. A sent
 * message the conversation already has is shown once, where the conversation has it.
 */
export function slackOutboxView(
  items: Items,
  messages: ReadonlyArray<SlackMessage>,
  viewer: SlackPerson,
): {
  readonly messages: ReadonlyArray<SlackMessage>;
  readonly delivery: ReadonlyMap<string, SlackOutboxState>;
} {
  const delivery = new Map<string, SlackOutboxState>();
  if (items.length === 0) return { messages, delivery };
  const present = new Set(messages.map((message) => message.ts));
  const pending: SlackMessage[] = [];
  for (const item of items) {
    const local = item.message ?? {
      ts: slackTsAt(item.sentAt),
      author: viewer,
      text: item.text,
      files: [],
    };
    delivery.set(local.ts, item.state);
    if (!present.has(local.ts)) pending.push(local);
  }
  return {
    messages: pending.length === 0 ? messages : mergeSlackMessages(messages, pending),
    delivery,
  };
}
