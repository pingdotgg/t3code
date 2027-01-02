import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  type OrchestrationV2GetThreadFamilyInput,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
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
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import {
  applyShellStreamEvent,
  getShellArrayReplacementIndex,
  type ShellStreamEvent,
} from "./shellReducer.ts";
import {
  createThreadFamilyAtoms,
  createThreadHasSubagentsAtom,
  threadFamilyRead,
} from "./threadFamilies.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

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

const makeFamilyServer = Effect.fn("test.makeFamilyServer")(function* () {
  const requests: OrchestrationV2GetThreadFamilyInput[] = [];
  const replies =
    yield* Queue.unbounded<
      Effect.Effect<OrchestrationV2ThreadFamily, OrchestrationV2GetShellSnapshotError>
    >();
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: OrchestrationV2GetThreadFamilyInput) => {
      requests.push(input);
      return Effect.flatten(Queue.take(replies));
    },
  } as unknown as WsRpcProtocolClient;
  const session = {
    client,
    initialConfig: Effect.succeed({ shellThreadFamilies: true } as never),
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
  return { replies, requests, runtime };
});

const thread = (
  id: string,
  parent: string | null = null,
  relationshipToParent: "fork" | "subagent" | null = null,
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  lineage: {
    parentThreadId: parent === null ? null : ThreadId.make(parent),
    rootThreadId: ThreadId.make("origin"),
    relationshipToParent,
  },
});
const agent = (id: string) => thread(id, "open", "subagent");
const source = (finished: ReadonlyArray<string>) =>
  ({
    runs: [],
    subagents: finished.map((id) => ({
      runId: null,
      status: "completed",
      childThreadId: ThreadId.make(id),
    })),
  }) as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">;

/** The thread "open", with `threads` in the shell and `finished` agents in its loaded turns. */
const makeOpenThread = Effect.fn("test.makeOpenThread")(function* (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  finished: ReadonlyArray<string>,
) {
  const { replies, requests, runtime } = yield* makeFamilyServer();
  const shell: EnvironmentShellState = {
    ...EMPTY_SHELL_STATE,
    status: "live",
    generation: 1,
    snapshot: Option.some({
      schemaVersion: 1,
      snapshotSequence: 3,
      projects: [],
      threads,
      archivedThreads: [],
    }),
  };
  const shellState = Atom.make(AsyncResult.success(shell));
  const shellValue = Atom.make(shell);
  const phase = Atom.make("connected" as const);
  const noTags = Atom.make(null);
  const groupsEnabled = Atom.make(true);
  const loaded = Atom.make(source(finished));
  const families = createThreadFamilyAtoms(runtime, () => shellState);
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom: Atom.make({ isReady: false, entries: new Map() }),
    connectionPhaseAtom: () => phase,
    snapshotAtom: families.snapshotAtom,
    shellStateAtom: () => shellValue,
    threadFamilyAtom: families.familyAtom,
    subagentsSourceAtom: () => loaded,
    threadRows: families,
    hiddenThreadTagsAtom: () => noTags,
    threadGroupsEnabledAtom: () => groupsEnabled,
  });
  const ref = { environmentId: TARGET.environmentId, threadId: ThreadId.make("open") };
  const hasSubagents = createThreadHasSubagentsAtom({
    subagentsSourceAtom: () => loaded,
    descendantSubagentsAtom: shells.descendantSubagentsAtom,
    excludedSubagentIdsAtom: shells.excludedOpenSubagentIdsAtom,
    quietThreadShellAtom: shells.quietThreadShellAtom,
    firstSubagentAtom: families.firstSubagentAtom,
    removedAtAtom: families.removedAtAtom,
  })(ref);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  registry.mount(families.snapshotAtom(ref.environmentId));
  const ids = () =>
    registry.get(families.snapshotAtom(ref.environmentId))?.threads.map(({ id }) => id);
  const reply = Effect.fn("test.replyRows")(function* (
    onlyThreadIds: ReadonlyArray<string>,
    rows: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) {
    yield* Queue.offer(replies, Effect.succeed({ snapshotSequence: 3, threads: rows }));
    yield* AtomRegistry.getResult(
      registry,
      families.threadRowsAtom(
        ref.environmentId,
        ref.threadId,
        onlyThreadIds.map((id) => ThreadId.make(id)),
      ),
      { suspendOnWaiting: true },
    );
  });
  return {
    families,
    hasSubagents,
    ids,
    ref,
    registry,
    replies,
    reply,
    requests,
    shells,
    source: loaded,
  };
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
      const { replies, runtime } = yield* makeFamilyServer();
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

  it.effect("reads an open thread's missing rows by id, up to the thread it was forked from", () =>
    Effect.gen(function* () {
      const h = yield* makeOpenThread([thread("origin"), agent("listed")], ["listed", "idle"]);
      const fork = (id: string, parent: string) => thread(id, parent, "fork");
      h.registry.mount(h.shells.openThreadRowsAtom(h.ref));

      yield* h.reply(["open", "idle"], [fork("open", "middle"), agent("idle")]);
      yield* h.reply(["middle"], [fork("middle", "origin")]);
      expect(h.ids()).toEqual(["origin", "listed", "open", "idle", "middle"]);

      // An earlier turn loads: only its agent is read, and the rows already here stay.
      h.registry.set(h.source, source(["earlier", "listed", "idle"]));
      expect(h.ids()).toEqual(["origin", "listed", "open", "idle", "middle"]);
      yield* h.reply(["earlier"], [agent("earlier")]);
      expect(h.ids()).toEqual(["origin", "listed", "open", "idle", "middle", "earlier"]);
      expect(h.requests.map(({ onlyThreadIds }) => onlyThreadIds)).toEqual([
        ["open", "idle"],
        ["middle"],
        ["earlier"],
      ]);
    }),
  );

  it.effect("looks for an unloaded agent once every loaded one is archived", () =>
    Effect.gen(function* () {
      const h = yield* makeOpenThread([thread("open")], ["archived"]);
      h.registry.mount(h.shells.openThreadRowsAtom(h.ref));
      h.registry.mount(h.hasSubagents);
      expect(h.registry.get(h.hasSubagents)).toBe(true);
      yield* h.reply(["archived"], []);
      expect(h.registry.get(h.hasSubagents)).toBe(true);
      yield* Queue.offer(
        h.replies,
        Effect.succeed({ snapshotSequence: 3, threads: [agent("older")] }),
      );
      yield* AtomRegistry.getResult(
        h.registry,
        h.families.firstSubagentAtom(h.ref.environmentId, h.ref.threadId, []),
        { suspendOnWaiting: true },
      );
      expect(h.registry.get(h.hasSubagents)).toBe(true);
      expect(h.requests).toMatchObject([
        { onlyThreadIds: ["archived"] },
        { firstSubagentOnly: true, passedOver: [] },
      ]);
    }),
  );

  it.effect("takes an open thread's rows from its family when a view mounts that", () =>
    Effect.gen(function* () {
      const h = yield* makeOpenThread([thread("open")], ["idle"]);
      h.registry.mount(h.hasSubagents);
      h.families.mount(h.registry, h.ref.environmentId, h.ref.threadId);
      h.registry.mount(h.shells.openThreadRowsAtom(h.ref));
      yield* h.reply(["idle"], [thread("open"), agent("idle"), agent("older")]);
      expect(h.ids()).toEqual(["open", "idle", "older"]);
      expect(h.registry.get(h.hasSubagents)).toBe(true);
      expect(h.requests).toEqual([{ threadId: "open", compactShell: true, compactIds: true }]);
    }),
  );

  it.effect("finds a thread's unloaded agents without reading its family", () =>
    Effect.gen(function* () {
      const { replies, requests, runtime } = yield* makeFamilyServer();
      const parentId = ThreadId.make("parent");
      const agent = (id: string) => ({
        ...row(id),
        lineage: {
          parentThreadId: parentId,
          rootThreadId: parentId,
          relationshipToParent: "subagent" as const,
        },
      });
      const shellWith = (removedAt: ReadonlyMap<ThreadId, number>) =>
        AsyncResult.success<EnvironmentShellState>({
          ...EMPTY_SHELL_STATE,
          status: "live",
          generation: 1,
          removedAt,
        });
      const shellState = Atom.make(shellWith(new Map()));
      const families = createThreadFamilyAtoms(runtime, () => shellState);
      // The loaded turn holds one finished agent, whose thread the shell leaves out.
      const turn = (status: "completed" | "rolled_back") =>
        ({
          runs: [{ id: "run", status }],
          subagents: [
            { runId: "run", status: "completed", childThreadId: ThreadId.make("second") },
          ],
        }) as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">;
      const loaded = Atom.make(turn("completed"));
      const shellHas = Atom.family((_threadId: ThreadId) => Atom.make<{} | null>(null));
      const gone = Atom.make<ReadonlySet<ThreadId>>(new Set([ThreadId.make("second")]));
      const sources = {
        subagentsSourceAtom: () => loaded,
        excludedSubagentIdsAtom: () => gone,
        descendantSubagentsAtom: () => Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]),
        quietThreadShellAtom: ({ threadId }: { readonly threadId: ThreadId }) => shellHas(threadId),
        firstSubagentAtom: families.firstSubagentAtom,
        removedAtAtom: families.removedAtAtom,
      };
      const hasSubagents = createThreadHasSubagentsAtom(sources)({
        environmentId: TARGET.environmentId,
        threadId: parentId,
      });
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const reply = Effect.fn("test.reply")(function* (
        passedOver: ReadonlyArray<string>,
        snapshotSequence: number,
        threads: ReadonlyArray<OrchestrationV2ThreadShell>,
      ) {
        yield* Queue.offer(replies, Effect.succeed({ snapshotSequence, threads }));
        yield* AtomRegistry.getResult(
          registry,
          families.firstSubagentAtom(
            TARGET.environmentId,
            parentId,
            passedOver.map((id) => ThreadId.make(id)),
          ),
          { suspendOnWaiting: true },
        );
      });
      registry.mount(hasSubagents);

      // An older server returns the whole family.
      const parent = {
        ...row("parent"),
        lineage: { parentThreadId: null, rootThreadId: parentId, relationshipToParent: null },
      };
      yield* reply([], 3, [parent, agent("first")]);
      expect(registry.get(hasSubagents)).toBe(true);

      // Archived: one more read, and the last answer holds until it is back.
      const removals = new Map([[ThreadId.make("first"), 4]]);
      registry.set(shellState, shellWith(removals));
      expect(registry.get(hasSubagents)).toBe(true);
      yield* reply(["first"], 4, [agent("second")]);
      expect(registry.get(hasSubagents)).toBe(true);

      registry.set(loaded, turn("rolled_back"));
      expect(registry.get(hasSubagents)).toBe(true);
      yield* reply(["first", "second"], 4, [parent, agent("second"), agent("third")]);
      expect(registry.get(hasSubagents)).toBe(true);

      // A captain gave the thread back, so the shell has it as a thread of its own.
      registry.set(shellHas(ThreadId.make("third")), {});
      expect(registry.get(hasSubagents)).toBe(true);
      yield* reply(["first", "second", "third"], 5, []);
      expect(registry.get(hasSubagents)).toBe(false);

      // The loaded turns keep the record of an agent that was archived.
      registry.set(shellState, shellWith(new Map([...removals, [ThreadId.make("second"), 6]])));
      registry.set(loaded, turn("completed"));
      expect(registry.get(hasSubagents)).toBe(false);

      // A failed read keeps its last answer, and the removals still apply to it.
      const failed = (threads?: ReadonlyArray<OrchestrationV2ThreadShell>) =>
        AsyncResult.failure<OrchestrationV2ThreadFamily, string>(Cause.fail("read failed"), {
          previousSuccess: Option.fromUndefinedOr(
            threads && AsyncResult.success({ snapshotSequence: 6, threads }),
          ),
        });
      const firstRead = Atom.make(failed([agent("fourth")]));
      const nextRead = Atom.make(failed());
      const afterFailure = createThreadHasSubagentsAtom({
        ...sources,
        firstSubagentAtom: (_environmentId, _threadId, passedOver) =>
          passedOver.length === 0 ? firstRead : nextRead,
      })({ environmentId: TARGET.environmentId, threadId: parentId });
      registry.set(loaded, turn("rolled_back"));
      registry.mount(afterFailure);
      expect(registry.get(afterFailure)).toBe(true);
      registry.set(loaded, turn("completed"));
      registry.set(
        shellState,
        shellWith(
          new Map([...removals, [ThreadId.make("second"), 6], [ThreadId.make("fourth"), 7]]),
        ),
      );
      expect(registry.get(afterFailure)).toBe(true);
      registry.set(nextRead, failed([]));
      expect(registry.get(afterFailure)).toBe(false);
      // The server looks past every agent that no longer counts.
      expect(requests).toMatchObject(
        [[], ["first"], ["first", "second"], ["first", "second", "third"]].map((passedOver) => ({
          firstSubagentOnly: true,
          passedOver,
        })),
      );
    }),
  );
});
