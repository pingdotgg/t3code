import type { ApplicationStoredEvent, ThreadId } from "@t3tools/contracts";

import {
  isSubagentTranscriptEvent,
  shellEventOccurredAtMs,
  SUBAGENT_ACTIVITY_HEARTBEAT_MS,
  toShellApplicationEvent,
  type ShellApplicationEvent,
} from "./ShellStream.ts";

// A changed row costs what a snapshot row does, about 1.6 KB decoded. A busy host's trimmed
// snapshot (the 25 newest settled threads plus every open one) is about 50 rows, so a cursor with
// more changes after it takes the snapshot. One replay batch reads all of them.
const MAX_CHANGED_AGGREGATES = 50;

type ProjectChange = Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>;

interface ThreadChange {
  readonly threadId: ThreadId;
  readonly sequence: number;
  /** The last event a subagent's shell row keeps; 0 when none. */
  readonly subagentSequence: number;
  /** Epoch ms of the last kept subagent activity event, or null when unrecorded. */
  readonly subagentHeartbeatAt: number | null;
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

/**
 * The last change of the most recently changed projects and threads. It answers a cursor only
 * when it holds every change after it: commits publish here in sequence order and AUTOINCREMENT
 * leaves no gaps, so a gap, a repeat or an eviction moves its lower bound past that point.
 */
export function makeShellChangeLog(maxChanges = MAX_CHANGED_AGGREGATES) {
  // Ordered by each key's last change, oldest first.
  const changes = new Map<string, ShellChange>();
  let head: number | undefined;
  let coveredAfter = Number.POSITIVE_INFINITY;

  const recordThread = (
    stored: Extract<ApplicationStoredEvent, { readonly event: unknown }>,
    previous: ThreadChange | undefined,
  ): ThreadChange => {
    const { event, sequence } = stored;
    const occurredMs = shellEventOccurredAtMs(event);
    const isTranscript = isSubagentTranscriptEvent(event);
    const previousHeartbeat = previous?.subagentHeartbeatAt ?? null;
    const heartbeatDue =
      isTranscript &&
      occurredMs !== null &&
      previousHeartbeat !== null &&
      occurredMs - previousHeartbeat >= SUBAGENT_ACTIVITY_HEARTBEAT_MS;
    const keepForSubagent = !isTranscript || heartbeatDue;
    return {
      threadId: event.threadId,
      sequence,
      subagentSequence: keepForSubagent ? sequence : (previous?.subagentSequence ?? 0),
      subagentHeartbeatAt:
        event.type === "thread.deleted"
          ? null
          : (keepForSubagent || previousHeartbeat === null) && occurredMs !== null
            ? occurredMs
            : previousHeartbeat,
      acknowledgedSequence:
        "acknowledgesCommand" in toShellApplicationEvent(stored)
          ? sequence
          : (previous?.acknowledgedSequence ?? 0),
      subagentCreatedSequence:
        event.type === "thread.created" && event.payload.lineage.relationshipToParent === "subagent"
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
        if (changes.size > maxChanges) {
          const [oldestKey, oldest] = changes.entries().next().value!;
          changes.delete(oldestKey);
          coveredAfter = Math.max(coveredAfter, oldest.sequence);
        }
      }
    },

    /** The changes after a cursor, or undefined when the log cannot vouch for every one. */
    changesAfter(afterSequence: number): ShellChanges | undefined {
      if (head === undefined || afterSequence < coveredAfter || afterSequence > head) {
        return undefined;
      }
      const after: Array<ShellChange> = [];
      for (const change of changes.values()) {
        if (change.sequence > afterSequence) after.push(change);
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
      const sequence = subagentThreadIds.has(change.threadId)
        ? change.subagentSequence
        : change.sequence;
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
