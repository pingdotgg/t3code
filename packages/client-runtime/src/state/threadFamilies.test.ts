import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import {
  applyShellStreamEvent,
  getShellArrayReplacementIndex,
  type ShellStreamEvent,
} from "./shellReducer.ts";
import { createThreadFamilyAtoms, threadFamilyRead } from "./threadFamilies.ts";

const row = (id: string, title = id) =>
  ({ id: ThreadId.make(id), title }) as unknown as OrchestrationV2ThreadShell;

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-family"),
  label: "Family environment",
  httpBaseUrl: "https://family.example.test",
  wsBaseUrl: "wss://family.example.test",
});

function mountedStreamHarness() {
  const runtime = Atom.runtime(
    Layer.succeed(
      EnvironmentRegistry.EnvironmentRegistry,
      {} as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
    ),
  );
  const removedAt: ReadonlyMap<ThreadId, number> = new Map([[ThreadId.make("removed"), 9]]);
  const stateFor = (snapshot: OrchestrationV2ShellSnapshot, removals = removedAt) =>
    AsyncResult.success<EnvironmentShellState>({
      ...EMPTY_SHELL_STATE,
      status: "live",
      generation: 1,
      snapshot: Option.some(snapshot),
      removedAt: removals,
    });
  let snapshot = {
    schemaVersion: 1,
    snapshotSequence: 9,
    projects: [],
    threads: [row("a"), row("b"), row("c")],
    archivedThreads: [],
    olderSettled: { before: "2026-10-01T00:00:00.000Z", asOfSequence: 4, counts: [] },
  } as OrchestrationV2ShellSnapshot;
  const shellState = Atom.make(stateFor(snapshot));
  const families = createThreadFamilyAtoms(runtime, () => shellState);
  const registry = AtomRegistry.make();
  const atom = families.snapshotAtom(TARGET.environmentId);
  registry.mount(atom);
  const merged = () => registry.get(atom)!;
  const page = Atom.make<ReadonlyArray<OrchestrationV2ThreadFamily>>([
    { snapshotSequence: 5, threads: [row("b", "page copy"), row("old"), row("removed")] },
    { snapshotSequence: 3, threads: [row("stale-search-row")] },
  ]);
  return {
    registry,
    page,
    merged,
    mount: () => families.mountRows(registry, TARGET.environmentId, "older-settled:page", page),
    apply: (event: ShellStreamEvent, removals?: ReadonlyMap<ThreadId, number>) => {
      snapshot = applyShellStreamEvent(snapshot, {
        ...event,
        sequence: snapshot.snapshotSequence + 1,
      });
      registry.set(shellState, stateFor(snapshot, removals));
      return merged();
    },
    // The merge as `main` builds it: shell rows, then unseen rows of current, unremoved reads.
    expected: (removals: ReadonlyMap<ThreadId, number> = removedAt) => {
      const seen = new Set(snapshot.threads.map(({ id }) => id));
      const extras = registry
        .get(page)
        .filter((read) => read.snapshotSequence >= 4)
        .flatMap((read) =>
          read.threads.filter((thread) => {
            if (seen.has(thread.id)) return false;
            if ((removals.get(thread.id) ?? -1) > read.snapshotSequence) return false;
            seen.add(thread.id);
            return true;
          }),
        );
      return [...snapshot.threads, ...extras];
    },
  };
}

const patch = (id: string, title: string): ShellStreamEvent => ({
  kind: "thread.patched",
  sequence: 0,
  location: "active",
  threadId: ThreadId.make(id),
  patch: { title },
});

const connectedRuntime = Effect.fn("connectedRuntime")(function* (
  client: WsRpcProtocolClient,
  config: object = {},
) {
  const session = {
    client,
    initialConfig: Effect.succeed({ shellThreadFamilies: true, ...config } as never),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  } as unknown as RpcSession.RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const runtime = Atom.runtime(
    Layer.succeed(
      EnvironmentRegistry.EnvironmentRegistry,
      EnvironmentRegistry.EnvironmentRegistry.of({
        run,
        followStream,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
    ),
  );
  return runtime;
});

describe("createThreadFamilyAtoms", () => {
  it("keeps mounted rows equal to a full merge across streaming, structural and removal updates", () => {
    const h = mountedStreamHarness();
    const release = h.mount();
    const check = (removals?: ReadonlyMap<ThreadId, number>) => {
      const merged = h.merged().threads;
      const expected = h.expected(removals);
      expect(merged).toHaveLength(expected.length);
      expected.forEach((thread, index) => expect(merged[index]).toBe(thread));
    };
    check();
    const before = h.merged().threads;
    const streamed = h.apply(patch("b", "shell b")).threads;
    expect(streamed.map(({ title }) => title)).toEqual(["a", "shell b", "c", "old"]);
    // Thread lists rescan only row 1 when the merge keeps the reducer's replacement record.
    expect(getShellArrayReplacementIndex(before, streamed)).toBe(1);
    check();
    h.apply({ kind: "cursor", sequence: 0 });
    check();
    h.apply({
      kind: "thread.updated",
      sequence: 0,
      location: "active",
      thread: row("old", "live"),
    });
    check();
    h.apply(patch("old", "live again"));
    check();
    h.apply({
      kind: "thread.removed",
      sequence: 0,
      location: "active",
      threadId: ThreadId.make("old"),
    });
    check();
    const removals = new Map([
      [ThreadId.make("removed"), 9],
      [ThreadId.make("old"), 12],
    ]);
    h.apply(patch("a", "after removal"), removals);
    check(removals);
    h.registry.set(h.page, [
      { snapshotSequence: 20, threads: [row("old", "reread"), row("fresh")] },
    ]);
    h.apply(patch("c", "after reread"), removals);
    check(removals);
    release();
    h.apply(patch("a", "released"), removals);
    expect(h.merged().threads.map(({ id }) => id)).toEqual(["a", "b", "c"]);
    h.registry.dispose();
  });

  it("merges mounted rows behind shell rows until released", () => {
    const runtime = Atom.runtime(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        {} as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
      ),
    );
    const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
      AsyncResult.success<EnvironmentShellState>({
        ...EMPTY_SHELL_STATE,
        status: "live",
        generation: 1,
        snapshot: Option.some({
          schemaVersion: 1,
          snapshotSequence: 9,
          projects: [],
          threads: [row("kept")],
          archivedThreads: [],
          olderSettled: { before: "2026-10-01T00:00:00.000Z", asOfSequence: 4, counts: [] },
        } as OrchestrationV2ShellSnapshot),
        removedAt: new Map([[ThreadId.make("removed"), 9]]),
      }),
    );
    const families = createThreadFamilyAtoms(runtime, () => shellState);
    const registry = AtomRegistry.make();
    const merged = () => registry.get(families.snapshotAtom(TARGET.environmentId))?.threads;
    registry.mount(families.snapshotAtom(TARGET.environmentId));
    // A settled shelf page read at sequence 5: the shell's copy wins, a later removal drops a row.
    const page = Atom.make<ReadonlyArray<OrchestrationV2ThreadFamily>>([
      { snapshotSequence: 5, threads: [row("kept", "page copy"), row("old"), row("removed")] },
      // Read before the latest authoritative snapshot (sequence 4), whose removals it cleared.
      { snapshotSequence: 3, threads: [row("stale-search-row")] },
    ]);
    const release = families.mountRows(registry, TARGET.environmentId, "older-settled:page", page);
    expect(merged()?.map(({ id, title }) => [id, title])).toEqual([
      ["kept", "kept"],
      ["old", "old"],
    ]);
    release();
    expect(merged()?.map(({ id }) => id)).toEqual(["kept"]);
    registry.dispose();
  });

  it.effect("reads a family per shell generation and retries a failed read", () =>
    Effect.gen(function* () {
      const replies =
        yield* Queue.unbounded<
          Effect.Effect<OrchestrationV2ThreadFamily, OrchestrationV2GetShellSnapshotError>
        >();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: () => Effect.flatten(Queue.take(replies)),
      } as unknown as WsRpcProtocolClient;
      const runtime = yield* connectedRuntime(client);
      const parent = row("parent");
      const child = row("idle-child");
      const shellSnapshot = {
        schemaVersion: 1,
        snapshotSequence: 3,
        projects: [],
        threads: [parent],
        archivedThreads: [],
      } as OrchestrationV2ShellSnapshot;
      const shellAt = (generation: number): EnvironmentShellState => ({
        ...EMPTY_SHELL_STATE,
        status: "live",
        snapshot: Option.some(shellSnapshot),
        generation,
      });
      const shellState = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
        AsyncResult.success(shellAt(0)),
      );
      const families = createThreadFamilyAtoms(runtime, () => shellState);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const family = families.familyAtom(TARGET.environmentId, parent.id);
      const mergedIds = () =>
        registry.get(families.snapshotAtom(TARGET.environmentId))?.threads.map(({ id }) => id);
      // Waits for the read to finish either way; the assertions read its outcome.
      const settle = AtomRegistry.getResult(registry, family, { suspendOnWaiting: true }).pipe(
        Effect.ignore,
        Effect.tap(() => Effect.yieldNow),
      );
      registry.mount(families.snapshotAtom(TARGET.environmentId));
      families.mount(registry, TARGET.environmentId, parent.id);

      // A cached shell from before this session's first snapshot reads nothing.
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      expect(yield* Queue.size(replies)).toBe(0);

      registry.set(shellState, AsyncResult.success(shellAt(1)));
      yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 3, threads: [child] }));
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("settled");
      expect(mergedIds()).toEqual(["parent", "idle-child"]);

      // A new authoritative snapshot never reuses the old read, even while the next one waits
      // or fails.
      registry.set(shellState, AsyncResult.success(shellAt(2)));
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      expect(mergedIds()).toEqual(["parent"]);
      yield* Queue.offer(
        replies,
        Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "read failed" })),
      );
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("failed");
      expect(mergedIds()).toEqual(["parent"]);

      families.refresh(registry, TARGET.environmentId, parent.id);
      expect(threadFamilyRead(registry.get(family))).toBe("pending");
      yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 5, threads: [child] }));
      yield* settle;
      expect(threadFamilyRead(registry.get(family))).toBe("settled");
      expect(mergedIds()).toEqual(["parent", "idle-child"]);
    }),
  );

  const openThreadHarness = Effect.fn("openThreadHarness")(function* (config: object) {
    const replies = yield* Queue.unbounded<OrchestrationV2ThreadFamily>();
    const requests = yield* Queue.unbounded<ReadonlyArray<ThreadId> | undefined>();
    const runtime = yield* connectedRuntime(
      {
        [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: {
          readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
        }) =>
          Queue.offer(requests, input.relatedThreadIds).pipe(Effect.andThen(Queue.take(replies))),
      } as unknown as WsRpcProtocolClient,
      config,
    );
    const parent = ThreadId.make("parent");
    const related = Atom.make<ReadonlyArray<ThreadId> | null>(null);
    const shellAt = (removedAt: ReadonlyMap<ThreadId, number> = new Map()) =>
      AsyncResult.success<EnvironmentShellState>({
        ...EMPTY_SHELL_STATE,
        status: "live",
        generation: 1,
        snapshot: Option.some({
          schemaVersion: 1,
          snapshotSequence: 3,
          projects: [],
          threads: [row("parent"), row("running")],
          archivedThreads: [],
        } as OrchestrationV2ShellSnapshot),
        removedAt,
      });
    const shellState = Atom.make(shellAt());
    const families = createThreadFamilyAtoms(runtime, () => shellState, {
      relatedThreadIdsAtom: () => related,
      otherSubagentLimit: 1,
    });
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
      Effect.sync(() => registry.dispose()),
    );
    const open = families.openThreadAtom(TARGET.environmentId, parent);
    registry.mount(families.snapshotAtom(TARGET.environmentId));
    registry.mount(families.openThreadMountAtom(TARGET.environmentId, parent));
    return {
      requests,
      name: (...ids: ReadonlyArray<string>) =>
        registry.set(
          related,
          ids.map((id) => ThreadId.make(id)),
        ),
      remove: (id: string, sequence: number) =>
        registry.set(shellState, shellAt(new Map([[ThreadId.make(id), sequence]]))),
      reply: (family: OrchestrationV2ThreadFamily) =>
        Queue.offer(replies, family).pipe(
          Effect.andThen(
            AtomRegistry.getResult(registry, open, { suspendOnWaiting: true }).pipe(Effect.orDie),
          ),
          Effect.andThen(Effect.yieldNow),
        ),
      status: () => threadFamilyRead(registry.get(open)),
      mergedIds: () =>
        registry.get(families.snapshotAtom(TARGET.environmentId))?.threads.map(({ id }) => id),
    };
  });

  it.effect(
    "an open thread reads again only for threads it lacks, and keeps its rows meanwhile",
    () =>
      Effect.gen(function* () {
        const h = yield* openThreadHarness({ relatedThreadFamilies: true });
        // The first read does not wait for the thread's own turns, and what they name waits for it.
        expect(yield* Queue.take(h.requests)).toEqual([]);
        h.name("running");
        expect(yield* Queue.size(h.requests)).toBe(0);
        yield* h.reply({
          snapshotSequence: 3,
          threads: [row("parent"), row("a")],
          omittedSubagentCount: 1,
        });
        expect(h.mergedIds()).toEqual(["parent", "running", "a"]);

        // The answer already has a thread the turns name, or the shell lists it.
        h.name("running", "a");
        expect(h.status()).toBe("settled");
        h.name("running", "a", "old");
        expect(yield* Queue.take(h.requests)).toEqual(["a", "old", "running"]);
        expect(h.status()).toBe("pending");
        expect(h.mergedIds()).toEqual(["parent", "running", "a"]);
        yield* h.reply({
          snapshotSequence: 4,
          threads: [row("parent"), row("old"), row("a")],
          omittedSubagentCount: 1,
        });
        expect(h.mergedIds()).toEqual(["parent", "running", "old", "a"]);

        // Removing the one other subagent it read brings in the one it left out.
        h.remove("a", 6);
        expect(h.mergedIds()).toEqual(["parent", "running", "old"]);
        expect(yield* Queue.take(h.requests)).toEqual(["a", "old", "running"]);
        yield* h.reply({ snapshotSequence: 6, threads: [row("parent"), row("old"), row("b")] });
        expect(h.mergedIds()).toEqual(["parent", "running", "old", "b"]);
        h.remove("b", 8);
        expect(h.mergedIds()).toEqual(["parent", "running", "old"]);
        expect(h.status()).toBe("settled");
        expect(yield* Queue.size(h.requests)).toBe(0);
      }),
  );

  it.effect("an open thread reads the family once from a server that cannot narrow it", () =>
    Effect.gen(function* () {
      const h = yield* openThreadHarness({});
      expect(yield* Queue.take(h.requests)).toBeUndefined();
      yield* h.reply({ snapshotSequence: 3, threads: [row("parent"), row("a"), row("old")] });
      h.name("old");
      h.name("old", "older");
      h.remove("a", 6);
      yield* Effect.yieldNow;
      expect(h.status()).toBe("settled");
      expect(h.mergedIds()).toEqual(["parent", "running", "old"]);
      expect(yield* Queue.size(h.requests)).toBe(0);
    }),
  );
});
