import {
  applyThreadHistoryPage,
  applyThreadStreamItem,
  initialThreadStreamState,
  type ThreadStreamState,
} from "@t3tools/client-runtime/state/thread-stream";
import {
  GUEST_MESSAGE_MAX_ATTACHMENT_BYTES,
  GUEST_MESSAGE_MAX_ATTACHMENTS,
  type ThreadGuestMessage,
} from "@t3tools/contracts/guestShare";
import { type GuestMessageId } from "@t3tools/contracts/baseSchemas";
import { type GuestShareView, type GuestStreamEvent } from "@t3tools/contracts/guestStream";
import {
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { imageMimeType } from "@t3tools/shared/image";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

// The guest page's reducer, as apps/web/src/components/guest/guestStream.logic.ts has it: the
// share's thread items go through the reducer every stream-only view of a thread shares.

export interface GuestStreamState extends ThreadStreamState {
  readonly view: GuestShareView | null;
  readonly ended: boolean;
  /** Messages this page saw waiting that have no transcript row yet. */
  readonly awaitingRowIds: ReadonlySet<GuestMessageId>;
}

export const initialGuestStreamState: GuestStreamState = {
  ...initialThreadStreamState,
  view: null,
  ended: false,
  awaitingRowIds: new Set(),
};

export type GuestHistoryPageLoaded = {
  readonly type: "history-page";
  readonly cursor: string;
  readonly page: OrchestrationV2ThreadHistoryPage;
};

export const guestMessageIdOf = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" ? item.context?.guest?.guestMessageId : undefined;

function withPendingFrom(
  awaiting: ReadonlySet<GuestMessageId>,
  view: GuestShareView,
): ReadonlySet<GuestMessageId> {
  const pending = view.messages.filter((message) => message.status === "pending");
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
        awaitingRowIds: withPendingFrom(state.awaitingRowIds, event.view),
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
      const awaiting =
        event.item.kind === "snapshot" && next.projection !== null
          ? withQueuedFrom(state.awaitingRowIds, next.projection)
          : state.awaitingRowIds;
      return { ...state, ...next, awaitingRowIds: withoutPlaced(awaiting, placed) };
    }
    case "ended":
      return { ...state, ended: true };
  }
}

const EMPTY_GUEST_MESSAGES: ReadonlyArray<ThreadGuestMessage> = [];

/**
 * The guest's messages to show after the transcript, oldest first. The transcript is scanned only
 * when a message could still be unplaced, and an empty answer keeps one identity.
 */
export function unplacedGuestMessages(
  messages: ReadonlyArray<ThreadGuestMessage>,
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  awaitingRowIds: ReadonlySet<GuestMessageId>,
): ReadonlyArray<ThreadGuestMessage> {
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
  return unplaced.length === 0
    ? EMPTY_GUEST_MESSAGES
    : unplaced.toSorted((a, b) => a.submittedAt.localeCompare(b.submittedAt));
}

/** "23h left" or "5m left", rounded down but never below "1m left" before expiry. */
export function formatGuestExpiry(expiresAt: string, nowMs: number, resolve: M = mSource): string {
  const remainingMs = Date.parse(expiresAt) - nowMs;
  if (remainingMs <= 0) return resolve(msg("Expired"));
  const minutes = Math.max(1, Math.floor(remainingMs / 60_000));
  return minutes >= 60
    ? resolve(msg`${{ hours: Math.floor(minutes / 60) }}h left`)
    : resolve(msg`${{ minutes }}m left`);
}

/** The share an invite (`<shareId>.<signature>`) opens; the server checks the signature. */
export function inviteShareId(credential: string): string | null {
  const [shareId, signature] = credential.split(".");
  return shareId && signature ? shareId : null;
}

/** Why these files cannot go with one message, or null. The server checks the same limits. */
export function guestFilesProblem(
  files: ReadonlyArray<Pick<File, "type" | "size">>,
  resolve: M = mSource,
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
