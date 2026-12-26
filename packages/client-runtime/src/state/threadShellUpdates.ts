import { latestResultCompletedAt } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import type {
  DeleteThreadInput,
  PinThreadInput,
  ReorderActiveThreadInput,
  ReorderPinnedThreadInput,
  SetThreadAutoSettleInput,
  SetThreadGroupInput,
  SetThreadRuntimeModeInput,
  SnoozeThreadInput,
  UnsettleThreadInput,
  UpdateThreadMetadataInput,
} from "../operations/commands.ts";
import type { ThreadShellUpdate } from "./threadCommandQueue.ts";

type Row = Parameters<ThreadShellUpdate>[0];
const appliedRows = new WeakMap<object, { readonly source: Row; readonly row: Row }>();

/**
 * `apply(source)`, or the row it gave last time for the same `update` and `source`, so a change
 * to one thread leaves the rows of the others waiting as they are. Held per update, not per row:
 * the queue's readers can briefly see different updates for one row.
 */
export function applyOnce(update: object, source: Row, apply: (source: Row) => Row): Row {
  const held = appliedRows.get(update);
  if (held?.source === source) return held.row;
  const row = apply(source);
  appliedRows.set(update, { source, row });
  return row;
}

/** What each thread command does to the thread's shell row, shown before the server answers. */

// Until accepted, a thread with work or a question in progress stays: the server may refuse it.
export const settle: ThreadShellUpdate = (thread, now, accepted) =>
  !accepted &&
  (thread.pendingRuntimeRequest !== null ||
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status))
    ? thread
    : {
        ...thread,
        pendingRuntimeRequest: null,
        settledOverride: "settled",
        settledAt: thread.settledOverride === "settled" ? (thread.settledAt ?? now) : now,
        unsettledAt: thread.activeOrderKey == null ? thread.unsettledAt : null,
        activeOrderKey: null,
        activeOrderAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        snoozedAt: null,
        snoozedUntil: null,
      };

export const unsettle =
  (input: Pick<UnsettleThreadInput, "reason" | "restoreUnsettledAt">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    settledOverride: input.reason === "user" ? "active" : null,
    settledAt: null,
    unsettledAt:
      thread.settledOverride === "active"
        ? (thread.unsettledAt ?? null)
        : input.restoreUnsettledAt === undefined
          ? now
          : input.restoreUnsettledAt === null
            ? null
            : DateTime.makeUnsafe(input.restoreUnsettledAt),
  });

export const snooze =
  (input: Pick<SnoozeThreadInput, "snoozedUntil">): ThreadShellUpdate =>
  (thread, now, accepted) =>
    (!accepted &&
      ((thread.pendingRuntimeRequest !== null &&
        thread.pendingRuntimeRequest.kind !== "user_input") ||
        ["preparing", "queued", "starting"].includes(thread.status))) ||
    !(Date.parse(input.snoozedUntil) > DateTime.toEpochMillis(now))
      ? thread
      : {
          ...thread,
          snoozedUntil: DateTime.makeUnsafe(input.snoozedUntil),
          snoozedAt: now,
        };

export const unsnooze: ThreadShellUpdate = (thread) => ({
  ...thread,
  snoozedUntil: null,
  snoozedAt: null,
});

export const setAutoSettle =
  (input: Pick<SetThreadAutoSettleInput, "enabled">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    autoSettleDisabledAt: input.enabled ? null : (thread.autoSettleDisabledAt ?? now),
  });

export const pin =
  (input: Pick<PinThreadInput, "orderKey">): ThreadShellUpdate =>
  (thread, now) => ({
    ...thread,
    pinnedAt: thread.pinnedAt ?? now,
    pinOrderKey: thread.pinnedAt == null ? (input.orderKey ?? null) : thread.pinOrderKey,
    ...(thread.settledOverride === "settled"
      ? { settledOverride: "active" as const, settledAt: null, unsettledAt: now }
      : {}),
    snoozedUntil: null,
    snoozedAt: null,
  });

export const unpin: ThreadShellUpdate = (thread) => ({
  ...thread,
  pinnedAt: null,
  pinOrderKey: null,
});

export const reorderPin =
  (input: Pick<ReorderPinnedThreadInput, "orderKey">): ThreadShellUpdate =>
  (thread) => ({ ...thread, pinOrderKey: input.orderKey });

export const reorderActive =
  (input: Pick<ReorderActiveThreadInput, "orderKey">): ThreadShellUpdate =>
  (thread, now) => ({ ...thread, activeOrderKey: input.orderKey, activeOrderAt: now });

// Shown at once, so a composer that releases its accepted pick keeps showing it.
export const setModelSelection =
  (input: Required<Pick<UpdateThreadMetadataInput, "modelSelection">>): ThreadShellUpdate =>
  (thread) => ({ ...thread, modelSelection: input.modelSelection });

// Shown only once accepted: a message sent before that must still save the pick itself.
export const setRuntimeMode =
  (input: Pick<SetThreadRuntimeModeInput, "runtimeMode">): ThreadShellUpdate =>
  (thread, _now, accepted) =>
    accepted ? { ...thread, runtimeMode: input.runtimeMode } : thread;

export const rename =
  (input: Pick<UpdateThreadMetadataInput, "title">): ThreadShellUpdate =>
  (thread) =>
    input.title === undefined ? thread : { ...thread, title: input.title };

// As the server does it: seen just before the latest result, and a snooze that is over ends,
// or the row would say "Woke" again.
export const markUnread: ThreadShellUpdate = (thread, now) => {
  const resultAt = latestResultCompletedAt(thread);
  return thread.lastVisitedAt === undefined || resultAt === null
    ? thread
    : {
        ...thread,
        lastVisitedAt: DateTime.subtract(resultAt, { milliseconds: 1 }),
        ...(thread.snoozedUntil != null && DateTime.isLessThanOrEqualTo(thread.snoozedUntil, now)
          ? { snoozedUntil: null, snoozedAt: null }
          : {}),
      };
};

export const setGroup =
  (input: Pick<SetThreadGroupInput, "group">): ThreadShellUpdate =>
  (thread) => ({ ...thread, group: input.group });

// Lists leave archived rows out. Until accepted, a thread with tasks at work stays: the server
// refuses it.
export const archive: ThreadShellUpdate = (thread, now, accepted) =>
  !accepted && (thread.runningSubagentCount ?? 0) > 0 ? thread : { ...thread, archivedAt: now };

// Hides the row as an archive does: `deletedAt` would also close the open thread, before the
// server can refuse. The server keeps a thread in use without an error when asked `onlyIfUnused`.
export const remove =
  (input: Pick<DeleteThreadInput, "onlyIfUnused">): ThreadShellUpdate =>
  (thread, now) =>
    input.onlyIfUnused === true ? thread : { ...thread, archivedAt: now };
