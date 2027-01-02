import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { estimateSerializedBytes } from "./LiveStreamBudget.ts";

export class ReplayGap extends Schema.TaggedError<ReplayGap>()("ReplayGap", {}) {}
const gap = Schema.is(ReplayGap);
export const isReplayGap = (error: unknown): boolean =>
  gap(error) || (error instanceof Error && isReplayGap(error.cause));

const threadOf = (stored: ApplicationStoredEvent) =>
  "event" in stored ? stored.event.threadId : undefined;

// Insertion order is publication order. Removing a busy thread's oldest event can
// punch a hole in the global history without affecting any other thread's cursor.
export class RecentEvents {
  readonly #entries = new Map<number, { stored: ApplicationStoredEvent; bytes: number }>();
  readonly #threads = new Map<ThreadId, Set<number>>();
  readonly #evicted = new Map<ThreadId, number>();
  readonly rejectedThrough = new Map<ThreadId, number>();
  readonly heads = new Map<ThreadId, number>();
  shellRejectedThrough = -1;
  shellReload = Deferred.makeUnsafe<never, ReplayGap>();
  #through = 0;
  #bytes = 0;
  live = false;
  head: number;
  readonly startedAfter: number;

  constructor(startedAfter: number) {
    this.head = this.startedAfter = this.#through = startedAfter;
  }

  #remove(sequence: number) {
    const entry = this.#entries.get(sequence)!;
    this.#entries.delete(sequence);
    this.#bytes -= entry.bytes;
    this.#through = Math.max(this.#through, sequence);
    const thread = threadOf(entry.stored);
    if (thread === undefined) return;
    const keys = this.#threads.get(thread);
    if (!keys?.has(sequence)) return;
    this.#evicted.set(thread, sequence);
    keys.delete(sequence);
    if (!keys.size) this.#threads.delete(thread);
  }

  publish(events: ReadonlyArray<ApplicationStoredEvent>) {
    for (const stored of events) {
      const { sequence } = stored;
      const bytes = estimateSerializedBytes(stored);
      this.head = sequence;
      this.#bytes += bytes;
      this.#entries.set(sequence, { stored, bytes });
      const thread = threadOf(stored);
      if (thread !== undefined) {
        this.heads.set(thread, sequence);
        const keys = this.#threads.get(thread) ?? new Set<number>();
        this.#threads.set(thread, keys);
        keys.add(sequence);
        if (keys.size > 256) {
          // The shell can still need up to 1,000 events from one busy thread.
          const first = keys.values().next().value!;
          keys.delete(first);
          this.#evicted.set(thread, first);
        }
      }
      while (this.#entries.size > 4096 || this.#bytes > 16 * 1024 * 1024)
        this.#remove(this.#entries.keys().next().value!);
    }
  }

  invalidate(thread: ThreadId) {
    // Shells can already hold the refused item at the published head.
    this.shellRejectedThrough = this.head;
    Deferred.doneUnsafe(this.shellReload, Exit.fail(new ReplayGap()));
    this.shellReload = Deferred.makeUnsafe<never, ReplayGap>();
    this.rejectedThrough.set(thread, this.heads.get(thread) ?? this.head);
    for (const key of this.#threads.get(thread) ?? []) this.#remove(key);
  }

  thread(thread: ThreadId, after: number, through: number) {
    if (after < (this.#evicted.get(thread) ?? 0)) return undefined;
    const events: OrchestrationV2StoredEvent[] = [];
    for (const key of this.#threads.get(thread) ?? []) {
      const { stored } = this.#entries.get(key)!;
      if (key > after && key <= through && "event" in stored) events.push(stored);
    }
    return events;
  }

  all(after: number, through: number) {
    if (after < this.#through) return undefined;
    const events: ApplicationStoredEvent[] = [];
    for (const [key, { stored }] of this.#entries)
      if (key > after && key <= through) events.push(stored);
    return events;
  }
}
