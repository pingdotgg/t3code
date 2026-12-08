import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { concurrentNameLookups } from "../nameLookupThreads.ts";

/** A peer's host name that the system resolver did not resolve. */
export class PeerNameUnresolved extends Schema.TaggedError<PeerNameUnresolved>()(
  "PeerNameUnresolved",
  { host: Schema.String, code: Schema.UndefinedOr(Schema.String) },
) {}

/** A lookup that took longer than this marks its name as slow. */
const SLOW_AFTER_MS = 1_000;
/** How long a name stays marked slow without being looked up again. */
const SLOW_MEMORY_MS = 10 * 60_000;
/** How long a resolved name is trusted, so the requests of one call share a lookup. */
const FRESH_MS = 5_000;

export interface PeerNameResolver {
  /** Resolves `host` with the system resolver; rejects with its error. Never cancelled. */
  readonly lookup: (host: string) => Promise<unknown>;
  /** How many lookups the process can run at once, peer names and everything else together. */
  readonly concurrent: number;
}

const systemLookup = (host: string) =>
  new Promise<void>((resolve, reject) => {
    NodeDns.lookup(host, { all: true }, (error) => (error === null ? resolve() : reject(error)));
  });

/** How peer names are resolved. Tests replace it to hold a lookup the way a slow resolver does. */
export const Resolver = Context.Reference<PeerNameResolver>("t3/peer/PeerNameLookup/Resolver", {
  defaultValue: () => ({ lookup: systemLookup, concurrent: concurrentNameLookups() }),
});

type Waiter = (failure: PeerNameUnresolved | undefined) => void;
interface Pending {
  readonly waiters: Set<Waiter>;
  startedAt: number | undefined;
}

/**
 * Admits peer names to the system resolver, whose lookups share one pool with every outbound
 * request and cannot be cancelled. One lookup per name, queued (never refused) past a limit that
 * leaves room for the rest of the server; names whose last lookup was slow go last, in few slots.
 */
export const make = (resolver: PeerNameResolver, now: () => number) => {
  const reserved = Math.max(1, Math.floor(resolver.concurrent / 8));
  const limit = Math.max(1, resolver.concurrent - reserved);
  const slowLimit = Math.max(1, Math.floor(limit / 4));
  const pending = new Map<string, Pending>();
  const resolvedAt = new Map<string, number>();
  const slowAt = new Map<string, number>();

  const start = (host: string, entry: Pending) => {
    const startedAt = now();
    entry.startedAt = startedAt;
    const settle = (failure: PeerNameUnresolved | undefined) => {
      const settledAt = now();
      pending.delete(host);
      if (settledAt - startedAt > SLOW_AFTER_MS) slowAt.set(host, settledAt);
      else slowAt.delete(host);
      if (failure === undefined) resolvedAt.set(host, settledAt);
      else resolvedAt.delete(host);
      for (const waiter of entry.waiters) waiter(failure);
      admit();
    };
    resolver.lookup(host).then(
      () => settle(undefined),
      (error: unknown) =>
        settle(
          new PeerNameUnresolved({
            host,
            code:
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              typeof error.code === "string"
                ? error.code
                : undefined,
          }),
        ),
    );
  };

  const admit = () => {
    const time = now();
    for (const [host, at] of resolvedAt) if (time - at > FRESH_MS) resolvedAt.delete(host);
    for (const [host, at] of slowAt) {
      if (time - at > SLOW_MEMORY_MS && !pending.has(host)) slowAt.delete(host);
    }
    let running = 0;
    let slowRunning = 0;
    const waiting: Array<[string, Pending]> = [];
    for (const [host, entry] of pending) {
      if (entry.startedAt === undefined) {
        waiting.push([host, entry]);
        continue;
      }
      running += 1;
      if (slowAt.has(host) || time - entry.startedAt > SLOW_AFTER_MS) slowRunning += 1;
    }
    for (const slow of [false, true]) {
      for (const [host, entry] of waiting) {
        if (slowAt.has(host) !== slow) continue;
        if (running >= limit || (slow && slowRunning >= slowLimit)) break;
        running += 1;
        if (slow) slowRunning += 1;
        start(host, entry);
      }
    }
  };

  /** Settles once `host` resolves. An address needs no lookup. Interrupting it only stops waiting. */
  const resolved = (host: string): Effect.Effect<void, PeerNameUnresolved> =>
    Effect.suspend(() => {
      if (NodeNet.isIP(host) !== 0) return Effect.void;
      const at = resolvedAt.get(host);
      if (at !== undefined && now() - at <= FRESH_MS) return Effect.void;
      return Effect.callback<void, PeerNameUnresolved>((resume) => {
        const entry = pending.get(host) ?? { waiters: new Set<Waiter>(), startedAt: undefined };
        pending.set(host, entry);
        const waiter: Waiter = (failure) =>
          resume(failure === undefined ? Effect.void : Effect.fail(failure));
        entry.waiters.add(waiter);
        admit();
        return Effect.sync(() => {
          entry.waiters.delete(waiter);
          // A started lookup cannot be withdrawn; one still queued with nobody waiting can.
          if (
            entry.startedAt === undefined &&
            entry.waiters.size === 0 &&
            pending.get(host) === entry
          ) {
            pending.delete(host);
          }
        });
      });
    });

  return { resolved };
};
