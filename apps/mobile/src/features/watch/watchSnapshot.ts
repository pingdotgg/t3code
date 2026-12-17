import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { QueuedThreadMessage } from "../../state/thread-outbox-model";

// The Apple Watch app (apps/mobile/watch) decodes these shapes in
// WatchSnapshot.swift. Bump WATCH_SNAPSHOT_VERSION on breaking changes; the
// watch ignores versions it does not know.
export const WATCH_SNAPSHOT_VERSION = 1;

// The phone sends the whole list on every change through WatchConnectivity's
// application context, so keep it small: the rows a wrist can use.
export const WATCH_SNAPSHOT_MAX_THREADS = 25;
const WATCH_PREVIEW_MAX_CHARS = 280;

export interface WatchThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly projectTitle: string;
  readonly status: ThreadListStatus;
  /** The latest visible message, trimmed for the watch. */
  readonly preview: { readonly role: string; readonly text: string } | null;
}

export interface WatchSnapshot {
  readonly version: typeof WATCH_SNAPSHOT_VERSION;
  readonly threads: ReadonlyArray<WatchThread>;
}

// Rows that need the user come first, then running work, then the rest.
const STATUS_RANK: Record<ThreadListStatus, number> = {
  approval: 0,
  action: 0,
  input: 0,
  request: 0,
  failed: 1,
  limited: 1,
  preparing: 2,
  working: 2,
  waiting: 2,
  connecting: 2,
  reconnecting: 2,
  offline: 2,
  ready: 3,
};

function previewText(text: string): string {
  // Cut by code point: half of a surrogate pair is invalid JSON to Foundation,
  // and the watch would drop the whole snapshot.
  const characters = Array.from(text.replace(/\s+/g, " ").trim());
  return characters.length > WATCH_PREVIEW_MAX_CHARS
    ? `${characters
        .slice(0, WATCH_PREVIEW_MAX_CHARS - 1)
        .join("")
        .trimEnd()}…`
    : characters.join("");
}

function timestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * The inbox the watch shows: active, unsnoozed, unsettled root threads from
 * every connected environment, ordered by what needs the user.
 */
export function buildWatchSnapshot(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly now: string;
}): WatchSnapshot {
  const projectTitles = new Map(
    input.projects.map((project) => [`${project.environmentId}:${project.id}`, project.title]),
  );
  const rows = input.threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.lineage.relationshipToParent !== "subagent" &&
        thread.settledOverride !== "settled" &&
        !effectiveSnoozed(thread, { now: input.now }),
    )
    .map((thread) => ({ thread, status: resolveThreadListStatus(thread) }))
    .sort(
      (left, right) =>
        STATUS_RANK[left.status] - STATUS_RANK[right.status] ||
        timestampMs(right.thread.updatedAt) - timestampMs(left.thread.updatedAt) ||
        left.thread.id.localeCompare(right.thread.id),
    )
    .slice(0, WATCH_SNAPSHOT_MAX_THREADS);

  return {
    version: WATCH_SNAPSHOT_VERSION,
    threads: rows.map(({ thread, status }): WatchThread => {
      const latest = thread.source.latestVisibleMessage;
      return {
        environmentId: thread.environmentId,
        threadId: thread.id,
        // Empty titles are labelled by the watch, in its own language.
        title: thread.title.trim(),
        projectTitle: projectTitles.get(`${thread.environmentId}:${thread.projectId}`) ?? "",
        status,
        preview: latest === null ? null : { role: latest.role, text: previewText(latest.text) },
      };
    }),
  };
}

/** When the next snoozed thread wakes and rejoins the inbox, in epoch ms. */
export function nextWatchSnoozeWakeMs(
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "archivedAt" | "snoozedUntil">>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.archivedAt !== null || thread.snoozedUntil == null) continue;
    const wakeMs = Date.parse(thread.snoozedUntil);
    if (wakeMs > nowMs && (next === null || wakeMs < next)) next = wakeMs;
  }
  return next;
}

const WatchReply = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty()),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  text: Schema.String,
});
const decodeWatchReply = Schema.decodeUnknownOption(WatchReply);

/**
 * Turns a reply dictated on the watch into an outbox message, or null for
 * anything malformed or empty. The watch's id becomes the message and command
 * id, so a reply delivered twice (live message, then the queued retry) is the
 * same command to the server.
 */
export function watchReplyToOutboxMessage(
  payload: unknown,
  createdAt: string,
): QueuedThreadMessage | null {
  const decoded = decodeWatchReply(payload);
  if (decoded._tag === "None") return null;
  const reply = decoded.value;
  const text = reply.text.trim();
  if (text.length === 0) return null;
  return {
    environmentId: reply.environmentId,
    threadId: reply.threadId,
    messageId: MessageId.make(`watch-${reply.id}`),
    commandId: CommandId.make(`watch-${reply.id}`),
    text,
    attachments: [],
    // Like a message from an MCP app: the thread's own settings fill in when
    // it sends, and a running turn finishes before it.
    dispatchMode: "queue",
    createdAt,
  };
}
