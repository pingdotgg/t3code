/**
 * In-process event bus with a bounded replay buffer for SSE clients.
 *
 * Events are numbered monotonically from 1 and kept in a ring buffer (the last `maxEvents`), so a
 * reconnecting stream can replay what it missed with `since(afterSeq)`.
 */

import * as NodeCrypto from "node:crypto";

export interface SocietyBusEvent {
  readonly seq: number;
  readonly type: string;
  readonly ts: string;
  readonly payload: unknown;
}

export type SocietyBusListener = (event: SocietyBusEvent) => void;

const DEFAULT_MAX_EVENTS = 500;

export class SocietyEventBus {
  readonly instanceId: string = NodeCrypto.randomUUID();
  readonly #listeners = new Set<SocietyBusListener>();
  readonly #events: SocietyBusEvent[] = [];
  readonly #maxEvents: number;
  #seq = 0;

  constructor(maxEvents: number = DEFAULT_MAX_EVENTS) {
    this.#maxEvents = Number.isFinite(maxEvents)
      ? Math.max(1, Math.trunc(maxEvents))
      : DEFAULT_MAX_EVENTS;
  }

  emit<T>(type: string, payload: T): SocietyBusEvent {
    const event: SocietyBusEvent = {
      seq: (this.#seq += 1),
      type,
      ts: new Date().toISOString(),
      payload,
    };
    this.#events.push(event);
    if (this.#events.length > this.#maxEvents) {
      this.#events.splice(0, this.#events.length - this.#maxEvents);
    }
    // Snapshot the listeners so one that unsubscribes (or subscribes) during delivery cannot skew
    // this round, and isolate failures so one bad subscriber cannot break the others.
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener(event);
      } catch {
        // Deliberately swallowed: a broken subscriber must not break the bus or its siblings.
      }
    }
    return event;
  }

  subscribe(listener: SocietyBusListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  latestSeq(): number {
    return this.#seq;
  }

  /** Events with a `seq` greater than `afterSeq`, oldest first; empty when the buffer moved on. */
  since(afterSeq: number): SocietyBusEvent[] {
    return this.#events.filter((event) => event.seq > afterSeq);
  }
}
