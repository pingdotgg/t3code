import * as NodeDns from "node:dns";
import type * as NodeNet from "node:net";

import * as Context from "effect/Context";
import type * as Undici from "undici";

import { concurrentNameLookups } from "../nameLookupThreads.ts";
import { loadUndici, makeHttp1Dispatcher } from "../outboundHttp.ts";

/** A lookup that took longer than this marks its name as slow. */
const SLOW_AFTER_MS = 1_000;
/** How long a name stays marked slow without being looked up again. */
const SLOW_MEMORY_MS = 10 * 60_000;
/** The longest a peer request waits to connect; a queued lookup nobody asked for since is dropped. */
const ABANDONED_AFTER_MS = 10_000;

export interface PeerNameResolver {
  /** Resolves `host` with the system resolver; rejects with its error. Never cancelled. */
  readonly lookup: (
    host: string,
    options: NodeDns.LookupAllOptions,
  ) => Promise<ReadonlyArray<NodeDns.LookupAddress>>;
  /** How many lookups the process can run at once, peer names and everything else together. */
  readonly concurrent: number;
}

/** How peer names are resolved. Tests replace it to hold a lookup the way a slow resolver does. */
export const Resolver = Context.Reference<PeerNameResolver>("t3/peer/PeerNameLookup/Resolver", {
  defaultValue: () => ({
    lookup: (host, options) => NodeDns.promises.lookup(host, options),
    concurrent: concurrentNameLookups(),
  }),
});

type Waiter = (
  error: NodeJS.ErrnoException | null,
  addresses: ReadonlyArray<NodeDns.LookupAddress>,
) => void;
interface Pending {
  readonly waiters: Array<Waiter>;
  readonly options: NodeDns.LookupAllOptions;
  askedAt: number;
  startedAt: number | undefined;
}

/**
 * The name lookup of connections to peers. System lookups share one pool with every outbound
 * request and cannot be cancelled, so each name has one at a time and the rest queue, never
 * refused. Names whose last lookup was slow go last and never hold every slot.
 */
export const make = (resolver: PeerNameResolver, now: () => number) => {
  // A small pool has nothing to spare: there, peer names may use all of it while they answer.
  const reserved = resolver.concurrent < 4 ? 0 : Math.max(1, Math.floor(resolver.concurrent / 8));
  const limit = Math.max(1, resolver.concurrent - reserved);
  const slowLimit = Math.max(1, Math.floor(limit / 4));
  const pending = new Map<string, Pending>();
  const slowAt = new Map<string, number>();

  const start = (host: string, entry: Pending) => {
    const startedAt = now();
    entry.startedAt = startedAt;
    const settle: Waiter = (error, addresses) => {
      const settledAt = now();
      pending.delete(host);
      if (settledAt - startedAt > SLOW_AFTER_MS) slowAt.set(host, settledAt);
      else slowAt.delete(host);
      for (const waiter of entry.waiters) waiter(error, addresses);
      admit();
    };
    resolver.lookup(host, entry.options).then(
      (addresses) => settle(null, addresses),
      (error: NodeJS.ErrnoException) => settle(error, []),
    );
  };

  const admit = () => {
    const time = now();
    for (const [host, at] of slowAt) {
      if (time - at > SLOW_MEMORY_MS && !pending.has(host)) slowAt.delete(host);
    }
    let running = 0;
    let slowRunning = 0;
    const waiting: Array<[string, Pending]> = [];
    for (const [host, entry] of pending) {
      if (entry.startedAt !== undefined) {
        running += 1;
        if (slowAt.has(host) || time - entry.startedAt > SLOW_AFTER_MS) slowRunning += 1;
      } else if (time - entry.askedAt > ABANDONED_AFTER_MS) {
        pending.delete(host);
        const abandoned = Object.assign(new Error(`${host} was not looked up in time`), {
          code: "EAI_AGAIN",
        });
        for (const waiter of entry.waiters) waiter(abandoned, []);
      } else {
        waiting.push([host, entry]);
      }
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

  /** What a socket calls for a host name; it is never called for an address. */
  const lookup: NodeNet.LookupFunction = (hostname, options, callback) => {
    // Every connection of one client asks with the same family and hints.
    const entry = pending.get(hostname) ?? {
      waiters: [],
      options: { ...options, all: true },
      askedAt: 0,
      startedAt: undefined,
    };
    pending.set(hostname, entry);
    entry.askedAt = now();
    entry.waiters.push((error, addresses) => {
      const [first] = addresses;
      if (error !== null || first === undefined) {
        return callback(error ?? Object.assign(new Error(hostname), { code: "ENOTFOUND" }), "");
      }
      return options.all === true
        ? callback(null, [...addresses])
        : callback(null, first.address, first.family);
    });
    admit();
  };

  return { lookup };
};

/**
 * A fetch for requests to peers whose connections resolve names with `lookup`. A request that
 * goes through a proxy leaves its name to the proxy, as with the global fetch. It is undici's
 * own fetch: Node's built-in one rejects a dispatcher from another undici version.
 */
export const makeFetch = (
  lookup: NodeNet.LookupFunction,
  proxy?: Undici.EnvHttpProxyAgent.Options,
) => {
  const undici = loadUndici();
  const dispatcher = makeHttp1Dispatcher(undici, { connect: { lookup } }, proxy);
  const fetch = ((input, init) =>
    undici.fetch(
      input as Undici.RequestInfo,
      { ...init, dispatcher } as Undici.RequestInit,
    )) as typeof globalThis.fetch;
  return { fetch, close: () => dispatcher.destroy() };
};
