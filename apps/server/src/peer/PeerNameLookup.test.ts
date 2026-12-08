import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as PeerNameLookup from "./PeerNameLookup.ts";

/** A resolver whose lookups stay pending until the test settles them, with a clock it moves. */
const heldResolver = (concurrent: number) => {
  const held = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  const started: Array<string> = [];
  let time = 0;
  const names = PeerNameLookup.make(
    {
      concurrent,
      lookup: (host) =>
        new Promise<void>((resolve, reject) => {
          started.push(host);
          held.set(host, { resolve, reject });
        }),
    },
    () => time,
  );
  return {
    names,
    started,
    inFlight: () => held.size,
    advance: (ms: number) => {
      time += ms;
    },
    answer: (host: string) => {
      held.get(host)!.resolve();
      held.delete(host);
    },
    fail: (host: string) => {
      held.get(host)!.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
      held.delete(host);
    },
  };
};

const slowNames = (count: number) => Array.from({ length: count }, (_, i) => `slow-${i}.example`);

it.effect("queues names past the limit instead of refusing them", () =>
  Effect.gen(function* () {
    // Four lookups at once leave three for peer names.
    const resolver = heldResolver(4);
    const hosts = Array.from({ length: 9 }, (_, i) => `peer-${i}.example`);
    const waiting = yield* Effect.forEach(hosts, (host) =>
      resolver.names.resolved(host).pipe(Effect.forkChild({ startImmediately: true })),
    );
    expect(resolver.started).toEqual(hosts.slice(0, 3));
    for (const host of hosts) {
      resolver.answer(host);
      yield* Effect.yieldNow;
    }
    yield* Effect.forEach(waiting, Fiber.join);
    expect(resolver.started).toEqual(hosts);
  }),
);

it.effect("looks a name up once however many probes wait on it, and reports why it failed", () =>
  Effect.gen(function* () {
    const resolver = heldResolver(32);
    const waiting = yield* Effect.forEach([1, 2, 3], () =>
      resolver.names
        .resolved("gone.example")
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true })),
    );
    expect(resolver.started).toEqual(["gone.example"]);
    resolver.fail("gone.example");
    const failures = yield* Effect.forEach(waiting, Fiber.join);
    expect(failures.map((failure) => failure.code)).toEqual([
      "ENOTFOUND",
      "ENOTFOUND",
      "ENOTFOUND",
    ]);
    // An address is never looked up.
    yield* resolver.names.resolved("100.64.0.1");
    yield* resolver.names.resolved("::1");
    expect(resolver.started).toEqual(["gone.example"]);
  }),
);

it.effect("keeps abandoned lookups of slow names within the limit and off the system queue", () =>
  Effect.gen(function* () {
    // 32 lookups at once: 28 for peer names, 7 of them for names known to be slow.
    const resolver = heldResolver(32);
    const slow = slowNames(90);
    const probeAll = Effect.forEach(
      [...slow, "healthy.example"],
      (host) => resolver.names.resolved(host).pipe(Effect.timeoutOption("3 seconds")),
      { concurrency: "unbounded", discard: true },
    );
    // Each listing gives up after its timeout; the lookups it started stay with the resolver.
    for (let round = 0; round < 3; round += 1) {
      const listing = yield* probeAll.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(listing);
    }
    expect(resolver.inFlight()).toBe(28);
    expect(resolver.started).toEqual(slow.slice(0, 28));

    // The resolver gives up on them ten seconds later: now they are known to be slow.
    resolver.advance(10_000);
    for (const host of slow.slice(0, 28)) resolver.fail(host);
    yield* Effect.yieldNow;
    const listing = yield* Effect.forEach(
      [...slow.slice(0, 28), "healthy.example"],
      (host) => resolver.names.resolved(host).pipe(Effect.exit),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild({ startImmediately: true }));
    // Seven of them are retried; the rest wait, and the healthy name is not behind them.
    expect(resolver.started.slice(28)).toEqual([...slow.slice(0, 7), "healthy.example"]);
    resolver.answer("healthy.example");
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(listing);
  }),
);
