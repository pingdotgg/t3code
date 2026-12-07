import { it as effectIt } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { VisitThreadInput } from "../operations/commands.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./environmentShells.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { makeThreadOpenLedger, ThreadOpens } from "./threadSearch.ts";
import {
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

function setup(threadName: string, initial: Omit<Shell, "environmentId" | "id"> | null) {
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
  const tracker = createThreadVisitTracker({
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

effectIt.effect("tracks a thread as a service only while it is viewed", () =>
  Effect.gen(function* () {
    const commands = yield* Queue.unbounded<OrchestrationV2Command>();
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new BearerConnectionTarget({ environmentId, label: "Test", connectionId: "test" }),
      state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      session: yield* SubscriptionRef.make(
        Option.some({
          client: {
            [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
              Queue.offer(commands, command).pipe(Effect.as({ sequence: 1 })),
          },
        } as unknown as RpcSession),
      ),
    } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const viewing = yield* SubscriptionRef.make(false);
    // The socket connects after the cached shell is already showing.
    const transport = yield* SubscriptionRef.make(Option.none<RpcSession>());
    const thread = { ...v2ThreadShell, id: ThreadId.make("thread-service") };
    const shell: EnvironmentShellState = {
      ...EMPTY_SHELL_STATE,
      status: "live",
      snapshot: Option.some({ ...v2ShellSnapshot, threads: [thread] }),
    };
    // Built in the test's scope: visits already sent belong to the service's lifetime.
    const services = yield* Layer.build(
      layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(EnvironmentShells.EnvironmentShells, {
              changes: () => Stream.succeed(shell).pipe(Stream.concat(Stream.never)),
              quietChanges: () => Stream.succeed(shell).pipe(Stream.concat(Stream.never)),
            }),
            Layer.succeed(EnvironmentSessions.EnvironmentSessions, {
              sessionGeneration: () => Stream.succeed(1).pipe(Stream.concat(Stream.never)),
              transportSession: () => SubscriptionRef.changes(transport),
            } as unknown as EnvironmentSessions.EnvironmentSessions["Service"]),
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
              run: (_environmentId, effect) =>
                Effect.provideService(
                  effect,
                  EnvironmentSupervisor.EnvironmentSupervisor,
                  supervisor,
                ),
            } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(7)),
            ),
            Layer.succeed(ThreadViewing, { changes: SubscriptionRef.changes(viewing) }),
            ThreadOpens.layer,
          ),
        ),
      ),
    );
    const visits = Context.get(services, ThreadVisits);
    yield* visits.track({ environmentId, threadId: thread.id }).pipe(Effect.forkScoped);
    yield* Effect.yieldNow;
    expect(yield* Queue.size(commands)).toBe(0);

    yield* SubscriptionRef.set(viewing, true);
    yield* Effect.yieldNow;
    expect(yield* Queue.size(commands)).toBe(0);

    yield* SubscriptionRef.set(transport, Option.some({} as RpcSession));
    expect(yield* Queue.take(commands)).toMatchObject({
      type: "thread.visit",
      threadId: thread.id,
      opened: true,
    });
  }),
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
