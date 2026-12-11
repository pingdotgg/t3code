import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { PluginRunRole, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type {
  ThreadFeedActivity,
  ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";

export type RunActionFailure =
  | "interrupted"
  | "no-permission"
  | "run-closed"
  | "run-not-found"
  | "refused"
  | "steering-unavailable"
  | "dispatch"
  | "unknown";

/**
 * "unconfirmed" means the message may have been queued, so the person is offered Send again;
 * "rejected" means the server definitely did not take it.
 */
export type RunSendNotice = {
  readonly failure: RunActionFailure;
  readonly outcome: "unconfirmed" | "rejected";
};

function runActionFailure(result: AtomCommandResult<unknown, unknown>): RunActionFailure {
  if (isAtomCommandInterrupted(result)) return "interrupted";
  if (result._tag !== "Failure") return "unknown";
  const error = squashAtomCommandFailure(result);
  if (typeof error !== "object" || error === null || !("_tag" in error)) return "unknown";
  if (error._tag === "EnvironmentAuthorizationError") return "no-permission";
  if (error._tag !== "PluginCardError" || !("reason" in error)) return "unknown";
  switch (error.reason) {
    case "run-closed":
      return "run-closed";
    case "run-not-found":
      return "run-not-found";
    case "message-refused":
      return "refused";
    case "steering-unavailable":
    case "unavailable":
      return "steering-unavailable";
    case "dp-missing":
    case "dp-incompatible":
    case "dp-failed":
      return "dispatch";
    default:
      return "unknown";
  }
}

export function mapSendFailure(result: AtomCommandResult<unknown, unknown>): RunSendNotice {
  const failure = runActionFailure(result);
  return {
    failure,
    outcome: failure === "interrupted" || failure === "unknown" ? "unconfirmed" : "rejected",
  };
}

export type RunFeedRow =
  | { readonly kind: "assistant"; readonly id: string; readonly text: string }
  | {
      readonly kind: "user";
      readonly id: string;
      readonly text: string;
      readonly fromSupervisor: boolean;
    }
  | {
      readonly kind: "work";
      readonly id: string;
      readonly icon: ThreadFeedActivity["icon"];
      readonly title: string;
      readonly durationMs: number | null;
    };

export type RunFeedView =
  | { readonly kind: "loading" }
  | { readonly kind: "empty" }
  | { readonly kind: "no-session" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "rows";
      readonly rows: ReadonlyArray<RunFeedRow>;
      readonly hiddenCount: number;
    };

function activityDurationMs(activity: ThreadFeedActivity): number | null {
  const { startedAt, completedAt } = activity.projectedItem.item;
  if (startedAt === null || completedAt === null) return null;
  const ms = DateTime.toEpochMillis(completedAt) - DateTime.toEpochMillis(startedAt);
  return ms > 0 ? ms : null;
}

function runFeedRows(
  entries: ReadonlyArray<ThreadFeedEntry>,
  senderIsSupervisor: (threadId: ThreadId | undefined) => boolean,
): RunFeedRow[] {
  const rows: RunFeedRow[] = [];
  for (const entry of entries) {
    switch (entry.type) {
      case "message": {
        const { message } = entry;
        if (message.text.trim().length === 0) break;
        rows.push(
          message.role === "assistant"
            ? { kind: "assistant", id: entry.id, text: message.text }
            : {
                kind: "user",
                id: entry.id,
                text: message.text,
                fromSupervisor: senderIsSupervisor(message.senderThreadId),
              },
        );
        break;
      }
      case "sent-message":
        rows.push({ kind: "user", id: entry.id, text: entry.text, fromSupervisor: false });
        break;
      case "activity-group":
        for (const activity of entry.activities) {
          rows.push({
            kind: "work",
            id: activity.id,
            icon: activity.icon,
            title: activity.summary,
            durationMs: activityDurationMs(activity),
          });
        }
        break;
      default:
        break;
    }
  }
  return rows;
}

/**
 * `entries` is null while the thread detail is pending. A "From supervisor" label applies only
 * on the driver's feed, where the supervisor is the one steering it.
 */
export function buildRunFeedRows(input: {
  readonly role: PluginRunRole;
  readonly threadId: ThreadId | null;
  readonly entries: ReadonlyArray<ThreadFeedEntry> | null;
  readonly error: string | null;
  readonly supervisorThreadIds: ReadonlySet<ThreadId>;
  readonly limit: number;
}): RunFeedView {
  if (input.threadId === null) return { kind: "no-session" };
  if (input.error !== null) return { kind: "error", message: input.error };
  if (input.entries === null) return { kind: "loading" };
  const rows = runFeedRows(
    input.entries,
    (threadId) =>
      input.role === "driver" && threadId !== undefined && input.supervisorThreadIds.has(threadId),
  );
  if (rows.length === 0) return { kind: "empty" };
  const hiddenCount = Math.max(0, rows.length - Math.max(0, input.limit));
  return { kind: "rows", rows: rows.slice(hiddenCount), hiddenCount };
}

/**
 * The id the server deduplicates a run message by. A resend of the same draft keeps it, so a
 * send whose response was lost can be repeated without queueing the message twice.
 */
export function nextRequestId(current: string | null, event: "send", newId: () => string): string;
export function nextRequestId(current: string | null, event: "edited" | "confirmed"): null;
export function nextRequestId(
  current: string | null,
  event: "send" | "edited" | "confirmed",
  newId?: () => string,
): string | null {
  if (event !== "send") return null;
  return current ?? newId?.() ?? null;
}
