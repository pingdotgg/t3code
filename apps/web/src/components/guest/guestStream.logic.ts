import {
  GUEST_ATTACHMENT_ROUTE,
  GUEST_MEDIA_ROUTE,
  GUEST_MESSAGE_MAX_ATTACHMENT_BYTES,
  GUEST_MESSAGE_MAX_ATTACHMENTS,
  GUEST_SHARE_PARAM,
  GuestStreamEvent,
  type GuestMessageId,
  type GuestShareView,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2TurnItem,
  type ThreadGuestMessage,
} from "@t3tools/contracts";
import { imageMimeType } from "@t3tools/shared/image";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import {
  applyThreadHistoryPage,
  applyThreadStreamItem,
  initialThreadStreamState,
  type ThreadStreamState,
} from "@t3tools/client-runtime/state/thread-stream";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface GuestStreamState extends ThreadStreamState {
  readonly view: GuestShareView | null;
  readonly ended: boolean;
  /**
   * Messages this page saw waiting that have no transcript row yet. Survives reconnects, and a
   * message leaves once its row arrives, so a later bounded snapshot cannot bring it back.
   */
  readonly awaitingRowIds: ReadonlySet<GuestMessageId>;
}

export const initialGuestStreamState: GuestStreamState = {
  ...initialThreadStreamState,
  view: null,
  ended: false,
  awaitingRowIds: new Set(),
};

const guestMessageIdOf = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" ? item.context?.guest?.guestMessageId : undefined;

function withPendingFrom(
  awaiting: ReadonlySet<GuestMessageId>,
  previous: GuestShareView | null,
  view: GuestShareView,
): ReadonlySet<GuestMessageId> {
  // A full-access guest's message arrives already sent and may wait in the queue for its row.
  const known = new Set(previous?.messages.map((message) => message.id));
  const pending = view.messages.filter(
    (message) =>
      message.status === "pending" ||
      (previous !== null && message.status === "sent" && !known.has(message.id)),
  );
  if (pending.every((message) => awaiting.has(message.id))) return awaiting;
  return new Set([...awaiting, ...pending.map((message) => message.id)]);
}

/** A snapshot keeps each queued run's message, so a page opened while one waits learns of it. */
function withQueuedFrom(
  awaiting: ReadonlySet<GuestMessageId>,
  projection: OrchestrationV2ThreadProjection,
): ReadonlySet<GuestMessageId> {
  const queuedRunIds = new Set(
    projection.runs.filter((run) => run.status === "queued").map((run) => run.id),
  );
  const queued = projection.messages.flatMap((message) => {
    const id = message.context?.guest?.guestMessageId;
    return id !== undefined &&
      !awaiting.has(id) &&
      message.runId !== null &&
      queuedRunIds.has(message.runId)
      ? [id]
      : [];
  });
  return queued.length === 0 ? awaiting : new Set([...awaiting, ...queued]);
}

function withoutPlaced(
  awaiting: ReadonlySet<GuestMessageId>,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlySet<GuestMessageId> {
  const placed = items.flatMap((item) => {
    const id = guestMessageIdOf(item);
    return id !== undefined && awaiting.has(id) ? [id] : [];
  });
  if (placed.length === 0) return awaiting;
  const next = new Set(awaiting);
  for (const id of placed) next.delete(id);
  return next;
}

const decodeGuestStreamEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)),
);

/** Returns null for anything the server would never send, so a bad frame is skipped, not fatal. */
export const parseGuestStreamEvent = (data: string): GuestStreamEvent | null =>
  Option.getOrNull(decodeGuestStreamEvent(data));

/** A page of older turns, fetched from `cursor`. */
export type GuestHistoryPageLoaded = {
  readonly type: "history-page";
  readonly cursor: string;
  readonly page: OrchestrationV2ThreadHistoryPage;
};

/**
 * Applies the share's stream: its thread items go through the reducer every stream-only view of a
 * thread shares, and the share's own state is tracked beside it.
 */
export function applyGuestStreamEvent(
  state: GuestStreamState,
  event: GuestStreamEvent | GuestHistoryPageLoaded,
): GuestStreamState {
  switch (event.type) {
    case "history-page": {
      const next = applyThreadHistoryPage(state, event.cursor, event.page);
      if (next === state) return state;
      return {
        ...state,
        ...next,
        awaitingRowIds: withoutPlaced(
          state.awaitingRowIds,
          event.page.items.map((row) => row.item),
        ),
      };
    }
    case "view":
      // The page follows the share it names; a view of another one means the link changed.
      if (state.view !== null && state.view.shareId !== event.view.shareId) {
        return { ...state, ended: true };
      }
      return {
        ...state,
        view: event.view,
        awaitingRowIds: withoutPlaced(
          withPendingFrom(state.awaitingRowIds, state.view, event.view),
          state.projection?.visibleTurnItems.map((row) => row.item) ?? [],
        ),
      };
    case "thread": {
      const next = applyThreadStreamItem(state, event.item);
      if (next === state) return state;
      const placed =
        event.item.kind === "snapshot"
          ? (next.projection?.visibleTurnItems.map((row) => row.item) ?? [])
          : event.item.kind === "event" && event.item.event.type === "turn-item.updated"
            ? [event.item.event.payload]
            : [];
      let awaiting = state.awaitingRowIds;
      if (event.item.kind === "snapshot" && next.projection !== null) {
        // A reconnect can introduce a sent message whose row already fell out of the window.
        // Only the snapshot's queue proves a sent message still needs a row.
        const unresolved = state.view?.messages.filter(
          (message) => message.status !== "sent" && awaiting.has(message.id),
        );
        awaiting = withQueuedFrom(
          new Set(unresolved?.map((message) => message.id)),
          next.projection,
        );
      }
      return {
        ...state,
        ...next,
        awaitingRowIds: withoutPlaced(awaiting, placed),
      };
    }
    case "ended":
      return { ...state, ended: true };
  }
}

const EMPTY_GUEST_MESSAGES: ReadonlyArray<ThreadGuestMessage> = [];

/**
 * The guest's messages to show after the transcript, oldest first. Pending ones always show. A
 * sent or dismissed one shows only while it awaits a row (see `awaitingRowIds`): a queued send, or
 * a dismissal to report. The transcript is a bounded window, so any other resolved message is old
 * history, not something to place at the end.
 */
export function unplacedGuestMessages(
  messages: ReadonlyArray<ThreadGuestMessage>,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  awaitingRowIds: ReadonlySet<GuestMessageId>,
): ReadonlyArray<ThreadGuestMessage> {
  if (messages.length === 0) return EMPTY_GUEST_MESSAGES;
  const candidates = messages.filter(
    (message) => message.status === "pending" || awaitingRowIds.has(message.id),
  );
  if (candidates.length === 0) return EMPTY_GUEST_MESSAGES;
  const placed = new Set<GuestMessageId>();
  for (const row of items) {
    const id = guestMessageIdOf(row.item);
    if (id !== undefined) placed.add(id);
  }
  const unplaced = candidates.filter((message) => !placed.has(message.id));
  if (unplaced.length === 0) return EMPTY_GUEST_MESSAGES;
  return unplaced.toSorted((a, b) => a.submittedAt.localeCompare(b.submittedAt));
}

/** "23h left" or "5m left", rounded down but never below "1m left" before expiry. */
export function formatGuestExpiry(
  expiresAt: string,
  nowMs: number,
  resolve: MessageResolver = mSource,
): string {
  const remainingMs = Date.parse(expiresAt) - nowMs;
  if (remainingMs <= 0) return resolve(msg("Expired"));
  const minutes = Math.max(1, Math.floor(remainingMs / 60_000));
  return minutes >= 60
    ? resolve(msg`${{ hours: Math.floor(minutes / 60) }}h left`)
    : resolve(msg`${{ minutes }}m left`);
}

/**
 * The share an invite (`<shareId>.<signature>`) opens. Only used to name the share in the page
 * URL and to find this browser's session for it; the server checks the signature.
 */
export function inviteShareId(credential: string): string | null {
  const [shareId, signature] = credential.split(".");
  return shareId && signature ? shareId : null;
}

/** Where the guest page loads a file of the shared thread or of a waiting message. */
export const guestAttachmentUrl = (shareId: string, attachmentId: string) =>
  `${GUEST_ATTACHMENT_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&id=${encodeURIComponent(attachmentId)}`;

/** Where the guest page loads an image file on the host that an agent message embeds. */
export const guestMediaUrl = (shareId: string, path: string) =>
  `${GUEST_MEDIA_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&path=${encodeURIComponent(path)}`;

/**
 * Why these files cannot go with one message, or null. The server checks the same limits; this
 * only says so before the upload.
 */
export function guestFilesProblem(
  files: ReadonlyArray<Pick<File, "type" | "size">>,
  resolve: MessageResolver = mSource,
): string | null {
  if (files.length > GUEST_MESSAGE_MAX_ATTACHMENTS) {
    return resolve(
      msg`Attach up to ${{ count: GUEST_MESSAGE_MAX_ATTACHMENTS }} files to a message.`,
    );
  }
  if (files.reduce((total, file) => total + file.size, 0) > GUEST_MESSAGE_MAX_ATTACHMENT_BYTES) {
    return resolve(msg("Attached files can total up to 10 MB per message."));
  }
  const unsupported = files.some(
    (file) =>
      file.size === 0 ||
      (file.type.toLowerCase().startsWith("image/") &&
        imageMimeType({ name: "", mimeType: file.type }) === null),
  );
  return unsupported
    ? resolve(msg("This file cannot be attached. Images must be PNG, JPEG, GIF, or WebP."))
    : null;
}

/**
 * Image URLs for the thread's messages, which the timeline shows as previews. The map keeps its
 * identity while the rows do, because the timeline rebuilds its entries when it changes.
 */
export function createGuestAttachmentUrls(shareId: string) {
  let previousItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> | null = null;
  let previous: ReadonlyMap<string, string> = new Map();
  return (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>): ReadonlyMap<string, string> => {
    if (items === previousItems) return previous;
    previousItems = items;
    let count = 0;
    let same = true;
    for (const { item } of items) {
      if (item.type !== "user_message") continue;
      for (const attachment of item.attachments) {
        count += 1;
        if (same && !previous.has(attachment.id)) same = false;
      }
    }
    if (same && count === previous.size) return previous;
    const next = new Map<string, string>();
    for (const { item } of items) {
      if (item.type !== "user_message") continue;
      for (const attachment of item.attachments) {
        next.set(attachment.id, guestAttachmentUrl(shareId, attachment.id));
      }
    }
    previous = next;
    return previous;
  };
}
