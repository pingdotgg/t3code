import type {
  LanGroupId,
  LanGroupMessage,
  LanGroupMessageId,
  LanGroupStreamItem,
} from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";

import { hasDesktopNotifications, hasNotificationSound } from "../../threadNotifications";
import { mentionsMember, type LanGroupViewState } from "../client/reduce";

/**
 * A message that @-mentions me, newly written by someone else and not yet read, from the item
 * about to be applied to `view`. Replays, edits of known messages and resnapshots never count.
 */
export function newMentionOfMe(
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
  return mentionsMember(message, snapshot.me) ? message : null;
}

export interface MentionAlertPlan {
  readonly sound: boolean;
  readonly show: "toast" | "desktop" | null;
}

/**
 * Nothing while I am looking at that chat. Otherwise, as the person's notification settings
 * allow: an in-app toast while the window has focus, a desktop notification while it does not.
 */
export function planMentionAlert(input: {
  readonly mode: ClientSettings["notificationMode"];
  readonly inAppEnabled: boolean;
  readonly focused: boolean;
  readonly viewingThisChat: boolean;
  readonly desktopPermitted: boolean;
}): MentionAlertPlan {
  if (input.focused && input.viewingThisChat) return { sound: false, show: null };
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

let viewedChat: LanGroupId | null = null;

/** The chat on screen holds this while mounted, so its own messages raise no alert. */
export function holdViewedChat(groupId: LanGroupId): () => void {
  viewedChat = groupId;
  return () => {
    if (viewedChat === groupId) viewedChat = null;
  };
}

export function isViewingChat(groupId: LanGroupId): boolean {
  return viewedChat === groupId;
}
