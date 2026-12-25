import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  isSubagentTranscriptEvent,
  toShellApplicationEvent,
  type ShellApplicationEvent,
} from "./ShellStream.ts";

// A changed row costs what a snapshot row does, about 1.6 KB decoded. A busy host's trimmed
// snapshot (the 25 newest settled threads plus every open one) is about 50 rows, so a cursor with
// more visible changes after it takes the snapshot. One replay batch reads all of them.
const MAX_CHANGED_AGGREGATES = 50;
// Keep subagent transcript churn from evicting visible thread updates before clients reconnect.
const MAX_RETAINED_AGGREGATES = 2_048;

type ProjectChange = Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>;

interface ThreadChange {
  readonly threadId: ThreadId;
  readonly sequence: number;
  /** The last event a subagent's shell row keeps; 0 when none. */
  readonly subagentSequence: number;
  /** The last event that acknowledges a command; 0 when none. */
  readonly acknowledgedSequence: number;
  /** Its `thread.created` as a subagent; 0 when not seen. */
  readonly subagentCreatedSequence: number;
}

type ShellChange = ProjectChange | ThreadChange;

/** The last change of each project and thread after a cursor, oldest first. */
export interface ShellChanges {
  /** Every change through this sequence is listed, so the live tail resumes after it. */
  readonly throughSequence: number;
  readonly changes: ReadonlyArray<ShellChange>;
}

type ThreadStoredEvent = Extract<ApplicationStoredEvent, { readonly event: unknown }>;

const isSubagentCreated = (event: ThreadStoredEvent["event"]): boolean =>
  event.type === "thread.created" && event.payload.lineage.relationshipToParent === "subagent";

const shellSequence = (change: ThreadChange, isSubagent: boolean): number =>
  isSubagent ? change.subagentSequence : change.sequence;

/**
 * The last change of the most recently changed projects and threads. It answers a cursor only
 * when it holds every change after it: commits publish here in sequence order and AUTOINCREMENT
 * leaves no gaps, so a gap, a repeat or an eviction moves its lower bound past that point.
 */
export function makeShellChangeLog(
  maxChanges?: number,
  options?: {
    readonly knownSubagentThreadIds?: Iterable<string>;
  },
) {
  const maxVisible = maxChanges ?? MAX_CHANGED_AGGREGATES;
  const maxRetained = maxChanges ?? MAX_RETAINED_AGGREGATES;
  // Ordered by each key's last change, oldest first.
  const changes = new Map<string, ShellChange>();
  const subagentThreadIds = new Set<string>(options?.knownSubagentThreadIds);
  const archivedSubagentThreadIds = new Set<string>();
  let head: number | undefined;
  let coveredAfter = Number.POSITIVE_INFINITY;

  const recordThread = (
    stored: ThreadStoredEvent,
    previous: ThreadChange | undefined,
  ): ThreadChange => {
    const { event, sequence } = stored;
    return {
      threadId: event.threadId,
      sequence,
      subagentSequence: isSubagentTranscriptEvent(event)
        ? (previous?.subagentSequence ?? 0)
        : sequence,
      acknowledgedSequence:
        "acknowledgesCommand" in toShellApplicationEvent(stored)
          ? sequence
          : (previous?.acknowledgedSequence ?? 0),
      subagentCreatedSequence: isSubagentCreated(event)
        ? sequence
        : (previous?.subagentCreatedSequence ?? 0),
    };
  };

  return {
    /** Records committed events in the order they were published. */
    record(events: ReadonlyArray<ApplicationStoredEvent>): void {
      for (const stored of events) {
        if (head === undefined) {
          coveredAfter = stored.sequence - 1;
        } else if (stored.sequence !== head + 1) {
          coveredAfter = Math.max(coveredAfter, stored.sequence - 1, head);
          if (stored.sequence <= head) continue;
        }
        head = stored.sequence;
        if (!("aggregateKind" in stored)) {
          const { threadId, type } = stored.event;
          if (isSubagentCreated(stored.event)) {
            subagentThreadIds.add(threadId);
            archivedSubagentThreadIds.delete(threadId);
          } else if (type === "thread.archived") {
            if (subagentThreadIds.delete(threadId)) {
              archivedSubagentThreadIds.add(threadId);
            }
          } else if (type === "thread.unarchived") {
            if (archivedSubagentThreadIds.delete(threadId)) {
              subagentThreadIds.add(threadId);
            }
          } else if (type === "thread.deleted") {
            subagentThreadIds.delete(threadId);
            archivedSubagentThreadIds.delete(threadId);
          }
        }
        const key =
          "aggregateKind" in stored
            ? `project:${stored.aggregateId}`
            : `thread:${stored.event.threadId}`;
        const previous = changes.get(key);
        changes.delete(key);
        changes.set(
          key,
          "aggregateKind" in stored
            ? {
                aggregateKind: stored.aggregateKind,
                aggregateId: stored.aggregateId,
                type: stored.type,
                sequence: stored.sequence,
              }
            : recordThread(
                stored,
                previous === undefined || "aggregateKind" in previous ? undefined : previous,
              ),
        );
        if (changes.size > maxRetained) {
          const [oldestKey, oldest] = changes.entries().next().value!;
          changes.delete(oldestKey);
          coveredAfter = Math.max(coveredAfter, oldest.sequence);
        }
      }
    },

    /** The changes after a cursor, or undefined when the log misses one or too many are visible. */
    changesAfter(afterSequence: number): ShellChanges | undefined {
      if (head === undefined || afterSequence < coveredAfter || afterSequence > head) {
        return undefined;
      }
      const after: Array<ShellChange> = [];
      let visibleCount = 0;
      for (const change of changes.values()) {
        if (change.sequence <= afterSequence) continue;
        after.push(change);
        const isVisible =
          "aggregateKind" in change ||
          shellSequence(change, subagentThreadIds.has(change.threadId)) > afterSequence;
        if (isVisible) {
          visibleCount += 1;
          if (visibleCount > maxVisible) {
            return undefined;
          }
        }
      }
      return { throughSequence: head, changes: after };
    },
  };
}

/**
 * What replaying the events after `afterSequence` would coalesce to: each key's last event that
 * the subagent filter keeps, marked when the range acknowledged a command. Subagents created in
 * the range join `subagentThreadIds`, as replaying their `thread.created` would add them.
 */
export function shellReplayFromChanges(
  changes: ReadonlyArray<ShellChange>,
  afterSequence: number,
  subagentThreadIds: Set<string>,
): ReadonlyArray<ShellApplicationEvent> {
  return changes
    .flatMap((change): ReadonlyArray<ShellApplicationEvent> => {
      if ("aggregateKind" in change) return [change];
      if (change.subagentCreatedSequence > afterSequence) {
        subagentThreadIds.add(change.threadId);
      }
      const sequence = shellSequence(change, subagentThreadIds.has(change.threadId));
      if (sequence <= afterSequence) return [];
      return [
        {
          sequence,
          event: { threadId: change.threadId },
          ...(change.acknowledgedSequence > afterSequence && { acknowledgesCommand: true }),
        },
      ];
    })
    .sort((left, right) => left.sequence - right.sequence);
}
