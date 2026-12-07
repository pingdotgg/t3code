import type {
  LanGroupId,
  LanGroupMessage,
  LanGroupMessageId,
  LanGroupStreamItem,
} from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { hasDesktopNotifications, hasNotificationSound } from "../../threadNotifications";
import type { LanGroupViewState } from "../client/reduce";

/**
 * A message newly written by someone else and not yet read, from the item about to be applied
 * to `view`. Replays, edits of known messages (a progress card moving on) and resnapshots never
 * count.
 */
export function newMessageFromOther(
  view: LanGroupViewState,
  item: LanGroupStreamItem,
): LanGroupMessage | null {
  const snapshot = view.snapshot;
  if (item.type !== "event" || snapshot === null) return null;
  const { seq, event } = item.envelope;
  if (event.type !== "message.upserted" || seq <= snapshot.lastSeq) return null;
  const message = event.message;
  if (snapshot.messages.some((known) => known.id === message.id)) return null;
  if (message.author.type === "member" && message.author.memberId === snapshot.me) return null;
  if (message.seq <= snapshot.readSeq) return null;
  return message;
}

/** Events within this long of (re)connecting are the host catching up, not live. */
const CATCH_UP_MS = 3_000;

/**
 * When the stream last became live: null while it is not. A watcher joining a stream that is
 * already live counts it as live all along.
 */
export function nextLiveSince(
  since: number | null,
  view: LanGroupViewState,
  item: LanGroupStreamItem | null,
  now: number,
): number | null {
  if (view.connection !== "connected") return null;
  if (since !== null) return since;
  return item === null ? Number.NEGATIVE_INFINITY : now;
}

/** Messages that arrive while (re)connecting or just after are caught up: unread, no alert. */
export function isCatchingUp(liveSince: number | null, now: number): boolean {
  return liveSince === null || now - liveSince < CATCH_UP_MS;
}

export interface MessageAlertPlan {
  readonly sound: boolean;
  readonly show: "toast" | "desktop" | null;
}

/**
 * Nothing while I am looking at that group. Otherwise, as the person's notification settings
 * allow: an in-app toast while the window has focus, a desktop notification while it does not.
 */
export function planMessageAlert(input: {
  readonly mode: ClientSettings["notificationMode"];
  readonly inAppEnabled: boolean;
  readonly focused: boolean;
  readonly viewingThisGroup: boolean;
  readonly desktopPermitted: boolean;
}): MessageAlertPlan {
  if (input.focused && input.viewingThisGroup) return { sound: false, show: null };
  return {
    sound: hasNotificationSound(input.mode),
    show: input.focused
      ? input.inAppEnabled
        ? "toast"
        : null
      : hasDesktopNotifications(input.mode) && input.desktopPermitted
        ? "desktop"
        : null,
  };
}

/** Messages from one group shown as one alert while they keep coming. */
export interface AlertBurst {
  readonly count: number;
  /** Where the chat opens: the first message of the burst. */
  readonly firstMessageId: LanGroupMessageId;
  readonly lastAt: number;
}

const BURST_GAP_MS = 10_000;

/** Adds a message to the group's burst, or starts a new one when the last message is too old. */
export function addToBurst(
  burst: AlertBurst | undefined,
  messageId: LanGroupMessageId,
  now: number,
): AlertBurst {
  return burst !== undefined && now - burst.lastAt < BURST_GAP_MS
    ? { ...burst, count: burst.count + 1, lastAt: now }
    : { count: 1, firstMessageId: messageId, lastAt: now };
}

const SNIPPET_LENGTH = 120;

/** Markdown marks that read as noise in a one-line preview. */
function plainText(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A short plain-text preview: the text, else the files it carries, else what its card is. */
export function messageSnippet(message: LanGroupMessage, resolve: MessageResolver): string {
  const text = plainText(message.text);
  if (text !== "") {
    return text.length > SNIPPET_LENGTH ? `${text.slice(0, SNIPPET_LENGTH)}…` : text;
  }
  const attachments = message.attachments ?? [];
  if (attachments.length > 0) {
    return attachments
      .map((attachment) =>
        attachment.mimeType.startsWith("image/")
          ? resolve(msg("[Image] {name}", { name: attachment.name }))
          : resolve(msg("[File] {name}", { name: attachment.name })),
      )
      .join(" ");
  }
  switch (message.card?.type) {
    case "task-draft":
      return resolve(msg("Drafted tasks for the group owner to confirm"));
    case "job-request":
      return resolve(msg("An AI at work needs someone to approve or answer"));
    case "task-change":
      return resolve(msg("An AI proposes to change a task"));
    default:
      return "";
  }
}

/** A message to bring into view in its group's chat, e.g. from a clicked notification. */
export interface MessageFocusRequest {
  readonly groupId: LanGroupId;
  readonly messageId: LanGroupMessageId;
  readonly token: number;
}

let focusRequest: MessageFocusRequest | null = null;
let nextFocusToken = 1;
const focusListeners = new Set<() => void>();

const publishFocus = (next: MessageFocusRequest | null) => {
  focusRequest = next;
  for (const listener of focusListeners) listener();
};

export function requestMessageFocus(groupId: LanGroupId, messageId: LanGroupMessageId): void {
  publishFocus({ groupId, messageId, token: nextFocusToken++ });
}

export function readMessageFocus(): MessageFocusRequest | null {
  return focusRequest;
}

export function subscribeMessageFocus(listener: () => void): () => void {
  focusListeners.add(listener);
  return () => focusListeners.delete(listener);
}

/** The page took the request; a newer one stays. */
export function clearMessageFocus(token: number): void {
  if (focusRequest?.token === token) publishFocus(null);
}

// How many screens of each group are mounted: the chat and the group page both hold it.
const viewedGroups = new Map<LanGroupId, number>();

/** The group page on screen (any tab) holds this while mounted, so its messages raise no alert. */
export function holdViewedGroup(groupId: LanGroupId): () => void {
  viewedGroups.set(groupId, (viewedGroups.get(groupId) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (viewedGroups.get(groupId) ?? 1) - 1;
    if (left > 0) viewedGroups.set(groupId, left);
    else viewedGroups.delete(groupId);
  };
}

/** The chat's hold, from before the whole group page held it; the two count together. */
export function holdViewedChat(groupId: LanGroupId): () => void {
  return holdViewedGroup(groupId);
}

export function isViewingGroup(groupId: LanGroupId): boolean {
  return viewedGroups.has(groupId);
}
