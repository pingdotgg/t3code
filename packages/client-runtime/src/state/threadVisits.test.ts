import { it as effectIt } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellStreamItem,
  ThreadId,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import type { VisitThreadInput } from "../operations/commands.ts";
import { recordRpcStream } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { makeThreadOpenLedger, ThreadOpens } from "./threadSearch.ts";
import {
  createThreadReturnTracker,
  createThreadVisitTracker,
  layer,
  ThreadViewing,
  ThreadVisits,
  VISIT_DISPATCH_THROTTLE_MS,
  VISIT_RETRY_THROTTLE_MS,
} from "./threadVisits.ts";

const environmentId = EnvironmentId.make("env-visits");

interface Shell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly lastVisitedAt?: string | null;
  readonly opens?: { readonly openedAt: number } | null;
  readonly latestRun: { readonly completedAt: string | null } | null;
  readonly wokeAt?: string | null;
}

function at(seconds: number) {
  return `2026-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;
}

function setup(
  threadName: string,
  initial: Omit<Shell, "environmentId" | "id"> | null,
  signals?: "viewing" | "returns",
) {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  const threadId = ThreadId.make(threadName);
  const ref = { environmentId, threadId };
  const shellAtom = Atom.make<Shell | null>(
    initial === null ? null : { environmentId, id: threadId, ...initial },
  );
  // Visits the server accepted; offline ones fail without reaching it.
  const visits: Array<VisitThreadInput> = [];
  const localVisits: Array<string> = [];
  let online = true;
  let pendingResult: Effect.Effect<void, string> | undefined;
  const attempts: Array<VisitThreadInput> = [];
  const sessionGenerationAtom = Atom.make(1);
  const threadOpens = makeThreadOpenLedger();
  const viewingAtom = Atom.make(true);
  const returnsAtom = Atom.make(0);
  const tracker = createThreadVisitTracker({
    ...(signals === "viewing" ? { viewingAtom } : {}),
    ...(signals === "returns" ? { returnsAtom } : {}),
    threadOpens,
    threadShellAtom: () => shellAtom,
    sessionGenerationAtom: () => sessionGenerationAtom,
    visit: {
      label: "test-visit",
      run: (_registry, value) =>
        Effect.suspend(() => {
          attempts.push(value.input);
          const pending = pendingResult;
          pendingResult = undefined;
          if (online) visits.push(value.input);
          if (pending) return pending;
          if (!online) return Effect.fail("disconnected");
          return Effect.void;
        }),
    },
    markLocalVisit: (_ref, visitedAt) => localVisits.push(visitedAt),
  });
  const registry = AtomRegistry.make();
  return {
    ref,
    threadOpens,
    visits,
    localVisits,
    attempts,
    deferNextVisit: () => {
      const deferred = Deferred.makeUnsafe<void, string>();
      pendingResult = Deferred.await(deferred);
      return () => Deferred.doneUnsafe(deferred, Effect.fail("disconnected"));
    },
    setViewing: (value: boolean) => registry.set(viewingAtom, value),
    comeBack: () => registry.set(returnsAtom, registry.get(returnsAtom) + 1),
    reconnect: () => registry.set(sessionGenerationAtom, registry.get(sessionGenerationAtom) + 1),
    mount: () => registry.mount(tracker(ref)),
    setOnline: (value: boolean) => {
      online = value;
    },
    update: (patch: Partial<Shell>) => {
      const current = registry.get(shellAtom);
      registry.set(shellAtom, {
        environmentId,
        id: threadId,
        updatedAt: at(0),
        latestRun: null,
        ...current,
        ...patch,
      });
    },
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

it("records the open once, then throttles streaming visits", () => {
  using t = setup("thread-throttle", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

  vi.advanceTimersByTime(1_000);
  t.update({ updatedAt: at(11) });
  t.update({ updatedAt: at(12) });
  expect(t.visits).toHaveLength(1);

  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS - 1_000);
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(12) }]);
});

it.each(["viewing", "returns"] as const)(
  "asks the server to look again on coming back to a thread whose shell did not change (%s)",
  (signals) => {
    using t = setup(
      "thread-returned",
      { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null },
      signals,
    );
    t.mount();
    expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);
    // The server confirms the visit; from here the shell never changes.
    t.update({ lastVisitedAt: at(10), opens: { openedAt: 1 } });

    // The user works in the provider's own app, then comes back.
    if (signals === "viewing") {
      t.setViewing(false);
      t.setViewing(true);
    } else {
      t.comeBack();
    }
    expect(t.visits.slice(1)).toEqual([
      { threadId: t.ref.threadId, visitedAt: at(10), returned: true },
    ]);

    // It is no visit of its own: nothing is retried or repeated afterwards.
    vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS * 2);
    expect(t.visits).toHaveLength(2);
  },
);

it("a client that records visits itself sends the return with the server's watermark, not its clock", async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 2) });
  try {
    const threadId = ThreadId.make("thread-return-only");
    const ref = { environmentId, threadId };
    // Marked unread on another device: the watermark sits before the completion.
    const shellAtom = Atom.make<Shell | null>({
      environmentId,
      id: threadId,
      updatedAt: at(10),
      lastVisitedAt: at(9),
      latestRun: { completedAt: at(10) },
    });
    const returnsAtom = Atom.make(0);
    const sessionGenerationAtom = Atom.make(1);
    const sent: Array<VisitThreadInput> = [];
    let online = false;
    const tracker = createThreadReturnTracker({
      threadShellAtom: () => shellAtom,
      sessionGenerationAtom: () => sessionGenerationAtom,
      returnsAtom,
      visit: {
        label: "test-return",
        run: (_registry, value) =>
          Effect.suspend(() => {
            if (!online) return Effect.fail("disconnected");
            sent.push(value.input);
            return Effect.void;
          }),
      },
    });
    const registry = AtomRegistry.make();
    registry.mount(tracker(ref));
    expect(sent).toEqual([]);

    // The app comes back before its socket does; the new session carries the return.
    registry.set(returnsAtom, 1);
    await vi.advanceTimersByTimeAsync(0);
    online = true;
    registry.set(sessionGenerationAtom, 2);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ threadId, visitedAt: at(9), returned: true }]);

    // A later session alone is no return.
    registry.set(sessionGenerationAtom, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("sends an unseen completion without waiting for the throttle", () => {
  using t = setup("thread-completion", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  t.update({ updatedAt: at(20), latestRun: { completedAt: at(20) } });
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(20) }]);
});

it("keeps a mark-unread on the open thread until new activity lands", () => {
  using t = setup("thread-unread", { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  t.mount();
  t.update({ lastVisitedAt: at(10) });
  t.update({ lastVisitedAt: at(5) });
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);

  t.update({ updatedAt: at(30) });
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(30) }]);
});

it("waits for the shell and records local visits for servers without tracking", () => {
  using t = setup("thread-local", null);
  t.mount();
  expect(t.visits).toEqual([]);
  t.update({ updatedAt: at(10), latestRun: null });
  t.update({ updatedAt: at(11) });
  expect(t.visits).toEqual([]);
  expect(t.localVisits).toEqual([at(10), at(11)]);
});

it("drops a pending visit when the thread is no longer viewed", () => {
  using t = setup("thread-unmount", { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  const unmount = t.mount();
  t.update({ updatedAt: at(11) });
  unmount();
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);
});

it("retries a failed visit when the same shell returns after reconnect", async () => {
  using t = setup("thread-retry-failed", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.setOnline(false);
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toEqual([]);

  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);
});

it("retries rejected opens only once per connection generation", async () => {
  using t = setup("thread-rejection-throttle", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.setOnline(false);
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  for (let second = 1; second < 10; second++) {
    await vi.advanceTimersByTimeAsync(1_000);
    t.update({});
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(t.attempts).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(t.attempts).toHaveLength(1);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(2);
  t.update({ updatedAt: at(20), latestRun: { completedAt: at(20) } });
  await vi.advanceTimersByTimeAsync(3 * VISIT_DISPATCH_THROTTLE_MS);
  expect(t.attempts).toHaveLength(2);
});

const encodeShellStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));

effectIt.effect(
  "tracks a thread as a service through real runtime, respecting viewing gate and session retry",
  () => {
    const box = Story.Host.define("env-visits-service", {
      label: "Visits Box",
      httpBaseUrl: "https://env-visits-service.example.test",
    });
    const threadId = ThreadId.make("thread-service");
    const thread = { ...v2ThreadShell, id: threadId };
    let rejectNextVisit = false;

    return Story.make({ name: "thread-visits-service", hosts: [box] })(
      Story.Client.registerBearer(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do(
        "verify viewing gate with connected transport and rejected-visit session retry",
        (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            const commands = yield* Queue.unbounded<OrchestrationV2Command>();
            const viewing = yield* SubscriptionRef.make(false);
            const shellStream = yield* recordRpcStream(
              host,
              ORCHESTRATION_V2_WS_METHODS.subscribeShell,
              { encode: encodeShellStreamItem },
            );
            host.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, ({ socket, request }) =>
              Effect.gen(function* () {
                const command = request.payload as OrchestrationV2Command;
                yield* Queue.offer(commands, command);
                if (rejectNextVisit) {
                  rejectNextVisit = false;
                  socket.sendExitDie(request.id, "rejected");
                } else {
                  socket.sendExitSuccess(request.id, { sequence: 2 });
                }
              }),
            );
            const visitsLayer = layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  state.runtimeLayer(),
                  Layer.succeed(ThreadViewing, { changes: SubscriptionRef.changes(viewing) }),
                  ThreadOpens.layer,
                ),
              ),
            );
            const services = yield* Layer.build(visitsLayer);
            const visits = Context.get(services, ThreadVisits);
            const shells = Context.get(state.runtimeContext(), EnvironmentShells.EnvironmentShells);

            // 1. Viewing gate WITH live transport: while hidden, fresh live shells must not send visits.
            yield* visits
              .track({ environmentId: box.environmentId, threadId })
              .pipe(Effect.forkScoped);
            const sub1 = yield* shellStream.take();
            sub1.send(
              {
                kind: "snapshot",
                snapshot: {
                  ...v2ShellSnapshot,
                  snapshotSequence: 1,
                  threads: [
                    {
                      ...thread,
                      updatedAt: DateTime.makeUnsafe(at(10)),
                      lastVisitedAt: DateTime.makeUnsafe(at(0)),
                    },
                  ],
                },
              },
              { kind: "synchronized" },
            );
            yield* shells.changes(box.environmentId).pipe(
              Stream.filter((current) =>
                Option.exists(current.snapshot, (snap) => snap.snapshotSequence >= 1),
              ),
              Stream.runHead,
            );
            yield* TestClock.adjust("1 second");
            expect(yield* Queue.size(commands)).toBe(0);

            sub1.send({
              kind: "snapshot",
              snapshot: {
                ...v2ShellSnapshot,
                snapshotSequence: 2,
                threads: [
                  {
                    ...thread,
                    updatedAt: DateTime.makeUnsafe(at(20)),
                    lastVisitedAt: DateTime.makeUnsafe(at(0)),
                  },
                ],
              },
            });
            yield* shells.changes(box.environmentId).pipe(
              Stream.filter((current) =>
                Option.exists(current.snapshot, (snap) => snap.snapshotSequence >= 2),
              ),
              Stream.runHead,
            );
            yield* TestClock.adjust("1 second");
            expect(yield* Queue.size(commands)).toBe(0);

            // 2. Becoming visible sends only the current watermark (never the earlier hidden at(10)).
            rejectNextVisit = true;
            yield* SubscriptionRef.set(viewing, true);
            expect(yield* Queue.take(commands)).toMatchObject({
              type: "thread.visit",
              threadId,
              visitedAt: at(20),
              opened: true,
            });

            // 3. A rejected visit waits for a newer session generation even after the retry throttle expires.
            sub1.send({
              kind: "snapshot",
              snapshot: {
                ...v2ShellSnapshot,
                snapshotSequence: 3,
                threads: [
                  {
                    ...thread,
                    updatedAt: DateTime.makeUnsafe(at(20)),
                    lastVisitedAt: DateTime.makeUnsafe(at(0)),
                    title: "Still on session 1",
                  },
                ],
              },
            });
            yield* shells.changes(box.environmentId).pipe(
              Stream.filter((current) =>
                Option.exists(current.snapshot, (snap) => snap.snapshotSequence >= 3),
              ),
              Stream.runHead,
            );
            yield* TestClock.adjust(`${VISIT_RETRY_THROTTLE_MS} millis`);
            expect(yield* Queue.size(commands)).toBe(0);

            // 4. Reconnecting starts generation 2 and retries now that the throttle has already elapsed.
            yield* Story.Client.reconnect(box, { minGeneration: 2 }).run(state);
            expect(yield* Queue.take(commands)).toMatchObject({
              type: "thread.visit",
              threadId,
              opened: true,
            });
          }),
      ),
    );
  },
);
it("coalesces streaming updates to at least 60s while clearing unseen completions immediately", () => {
  expect(VISIT_DISPATCH_THROTTLE_MS).toBeGreaterThanOrEqual(60_000);
  using t = setup("thread-coalesce-60s", {
    updatedAt: at(1),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  expect(t.visits).toHaveLength(1);

  for (const seconds of [10, 20, 30, 40, 50]) {
    vi.advanceTimersByTime(10_000);
    t.update({ updatedAt: at(seconds) });
  }
  expect(t.visits).toHaveLength(1);

  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS - 50_000);
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(50) }]);

  // An unseen completion still clears immediately right after a throttled visit.
  vi.advanceTimersByTime(2_000);
  t.update({ updatedAt: at(52), latestRun: { completedAt: at(52) } });
  expect(t.visits.slice(2)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(52) }]);
});

it("retries a failed non-open visit after the 10s retry cooldown without waiting for the 60s streaming throttle", async () => {
  using t = setup("thread-retry-non-open-bypass", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

  // Fail a non-open streaming visit once the initial throttle window elapses.
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  t.setOnline(false);
  t.update({ updatedAt: at(20) });
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(2);
  expect(t.visits).toHaveLength(1);

  // Reconnect 2s later: must hold until the 10s retry cooldown, then dispatch without waiting 60s.
  await vi.advanceTimersByTimeAsync(2_000);
  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(VISIT_RETRY_THROTTLE_MS - 2_001);
  expect(t.visits).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(1);
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(20) }]);

  // A subsequent failure that reconnects after the 10s cooldown (still <60s) retries immediately.
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  t.setOnline(false);
  t.update({ updatedAt: at(30) });
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(VISIT_RETRY_THROTTLE_MS + 5_000);
  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits.slice(2)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(30) }]);

  // Healthy streaming updates after recovery still wait the full 60s streaming throttle.
  await vi.advanceTimersByTimeAsync(VISIT_RETRY_THROTTLE_MS);
  t.update({ updatedAt: at(40) });
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toHaveLength(3);

  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS - VISIT_RETRY_THROTTLE_MS);
  expect(t.visits.slice(3)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(40) }]);
});

it("bypasses throttling for unvisited wakes even when wokeAt equals updatedAt, and re-throttles once visited", () => {
  // Repro: new question wakes a snoozed thread with wokeAt === updatedAt; leaving after 20s must still clear Woke.
  {
    using t = setup("thread-wake-equal-updated", {
      updatedAt: at(10),
      lastVisitedAt: at(10),
      latestRun: null,
    });
    const unmount = t.mount();
    expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(15), wokeAt: at(15) });
    vi.advanceTimersByTime(20_000);
    unmount();

    expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(15) }]);
  }

  // Subsequent streaming updates after the wake is visited must remain throttled to 60s.
  {
    using t = setup("thread-wake-rethrottle", {
      updatedAt: at(10),
      lastVisitedAt: at(10),
      latestRun: null,
    });
    t.mount();
    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(15), wokeAt: at(15) });
    expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(15) }]);

    // Streaming before the wake visit's echo stays throttled.
    t.update({ updatedAt: at(16), wokeAt: at(15) });
    expect(t.visits).toHaveLength(2);

    t.update({ lastVisitedAt: at(15) });
    vi.advanceTimersByTime(10_000);
    t.update({ updatedAt: at(25), wokeAt: at(15) });
    expect(t.visits).toHaveLength(2);

    vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS - 10_000);
    expect(t.visits.slice(2)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(25) }]);
  }

  // Edge cases: null lastVisitedAt and wokeAt < updatedAt both bypass throttling; scheduled wake > updatedAt advances to wokeAt.
  {
    using t = setup("thread-wake-null-visited", {
      updatedAt: at(10),
      lastVisitedAt: null,
      latestRun: null,
    });
    t.mount();
    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(15), wokeAt: at(15) });
    expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(15) }]);

    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(20), wokeAt: at(18), lastVisitedAt: at(15) });
    expect(t.visits.slice(2)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(20) }]);

    vi.advanceTimersByTime(5_000);
    t.update({ updatedAt: at(20), wokeAt: at(25), lastVisitedAt: at(20) });
    expect(t.visits.slice(3)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(25) }]);
  }

  // Legacy servers (lastVisitedAt === undefined) still record local visits with max(updatedAt, wokeAt).
  {
    using t = setup("thread-wake-local", {
      updatedAt: at(10),
      latestRun: null,
    });
    t.mount();
    t.update({ updatedAt: at(15), wokeAt: at(15) });
    t.update({ updatedAt: at(15), wokeAt: at(20) });
    expect(t.visits).toEqual([]);
    expect(t.localVisits).toEqual([at(10), at(15), at(20)]);
  }
});
