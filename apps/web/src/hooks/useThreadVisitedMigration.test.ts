import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ThreadId, type OrchestrationV2ShellSnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import { startThreadVisitedMigration } from "./useThreadVisitedMigration";

type ThreadShellAtoms = ReturnType<typeof createEnvironmentThreadShellAtoms>;

const state = vi.hoisted(() => ({
  localVisits: {} as Record<string, string>,
  shells: null as ThreadShellAtoms | null,
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({ runAtomCommand: vi.fn() }));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: { getState: () => ({ threadLastVisitedAtById: state.localVisits }) },
}));
vi.mock("../state/threads", () => ({
  environmentThreadShells: new Proxy({} as ThreadShellAtoms, {
    get: (_target, prop) => Reflect.get(state.shells as ThreadShellAtoms, prop),
  }),
  threadEnvironment: { visit: {} },
}));

const localVisit = "2026-10-27T10:00:00.000Z";
const visitMap = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  Object.fromEntries(
    threads.map((t) => [scopedThreadKey(scopeThreadRef(t.environmentId, t.id)), localVisit]),
  );

const catalogFor = (ids: ReadonlyArray<EnvironmentId>) => ({
  isReady: true,
  entries: new Map(
    ids.map((environmentId) => [
      environmentId,
      {
        target: new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: "https://example.test",
          wsBaseUrl: "wss://example.test",
        }),
        profile: Option.none(),
        enabled: true,
      },
    ]),
  ),
});

function setup(threads: ReadonlyArray<EnvironmentThreadShell>, localVisits = visitMap(threads)) {
  state.localVisits = localVisits;
  vi.mocked(runAtomCommand).mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  let callbackRuns = 0;
  const subscribe = registry.subscribe.bind(registry);
  vi.spyOn(registry, "subscribe").mockImplementation((atom, fn, opts) =>
    subscribe(
      atom,
      (value) => {
        callbackRuns += 1;
        fn(value);
      },
      opts,
    ),
  );
  const snapshotAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(null).pipe(Atom.keepAlive),
  );
  const catalogValueAtom = Atom.make(catalogFor([])).pipe(Atom.keepAlive);
  state.shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom: () => Atom.make("connected" as const),
    snapshotAtom,
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  let sequence = 0;
  const environments = new Set<EnvironmentId>();
  const setThreads = (next: ReadonlyArray<EnvironmentThreadShell>) => {
    sequence += 1;
    const byEnv = new Map<EnvironmentId, Array<EnvironmentThreadShell["source"]>>(
      [...environments].map((id) => [id, []]),
    );
    for (const t of next) {
      environments.add(t.environmentId);
      const { lastVisitedAt: _, ...rest } = t.source;
      const source = {
        ...rest,
        title: t.title,
        itemCount: t.itemCount,
        updatedAt: DateTime.makeUnsafe(t.updatedAt),
        ...(t.lastVisitedAt !== undefined && {
          lastVisitedAt: t.lastVisitedAt === null ? null : DateTime.makeUnsafe(t.lastVisitedAt),
        }),
      };
      byEnv.set(t.environmentId, [...(byEnv.get(t.environmentId) ?? []), source]);
    }
    registry.set(catalogValueAtom, catalogFor([...environments]));
    for (const [id, envThreads] of byEnv) {
      registry.set(snapshotAtom(id), {
        schemaVersion: 1,
        snapshotSequence: sequence,
        projects: [],
        threads: envThreads,
        archivedThreads: [],
      });
    }
    while (tasks.length > 0) tasks.shift()?.();
  };
  setThreads(threads);
  const stop = startThreadVisitedMigration(registry);
  return {
    callbackRuns: () => callbackRuns,
    setThreads,
    [Symbol.dispose]() {
      stop();
      registry.dispose();
      state.shells = null;
    },
  };
}

describe("startThreadVisitedMigration", () => {
  it("preserves mark unread when a client with a newer local visit reloads", () => {
    using _migration = setup([makeThreadFixture({ lastVisitedAt: "2026-10-27T09:59:59.999Z" })]);

    expect(runAtomCommand).not.toHaveBeenCalled();
  });

  it("seeds unset visits once per environment and thread", () => {
    const thread = makeThreadFixture({ lastVisitedAt: null });
    const remote = { ...thread, environmentId: EnvironmentId.make("remote") };
    using migration = setup([thread, remote]);

    expect(vi.mocked(runAtomCommand).mock.calls.map((call) => call[2])).toEqual([
      {
        environmentId: thread.environmentId,
        input: { threadId: thread.id, visitedAt: localVisit },
      },
      {
        environmentId: remote.environmentId,
        input: { threadId: remote.id, visitedAt: localVisit },
      },
    ]);
    migration.setThreads([{ ...thread }, { ...remote }]);
    expect(runAtomCommand).toHaveBeenCalledTimes(2);
  });

  it("waits for a cached shell without a server visit before seeding it", () => {
    const { lastVisitedAt: _, ...legacy } = makeThreadFixture({ lastVisitedAt: null });
    using migration = setup([legacy], {});
    state.localVisits = visitMap([legacy]);
    expect(runAtomCommand).not.toHaveBeenCalled();

    migration.setThreads([{ ...legacy, lastVisitedAt: null }]);
    expect(runAtomCommand).toHaveBeenCalledTimes(1);
  });

  it("skips re-running on existing shell updates while seeding newly added thread refs", () => {
    const existing = makeThreadFixture({ id: ThreadId.make("t-1"), lastVisitedAt: null });
    const archived = makeThreadFixture({
      id: ThreadId.make("t-2"),
      archivedAt: localVisit,
      lastVisitedAt: null,
    });
    const sideChat = makeThreadFixture({
      environmentId: EnvironmentId.make("remote"),
      id: ThreadId.make("t-3"),
      lineage: {
        rootThreadId: existing.id,
        parentThreadId: existing.id,
        relationshipToParent: "fork",
        sideChat: true,
      },
      lastVisitedAt: null,
    });
    using migration = setup([existing], visitMap([existing, archived, sideChat]));
    expect(migration.callbackRuns()).toBe(1);
    expect(runAtomCommand).toHaveBeenCalledTimes(1);

    for (let tick = 1; tick <= 5; tick += 1) {
      migration.setThreads([
        {
          ...existing,
          title: `Streaming ${tick}`,
          itemCount: tick,
          updatedAt: `2026-10-27T10:00:0${tick}.000Z`,
        },
      ]);
    }
    expect(migration.callbackRuns()).toBe(1);
    expect(runAtomCommand).toHaveBeenCalledTimes(1);

    migration.setThreads([existing, archived]);
    migration.setThreads([existing, archived, sideChat]);
    expect(migration.callbackRuns()).toBe(3);
    expect(vi.mocked(runAtomCommand).mock.calls.map((call) => call[2])).toEqual(
      [existing, archived, sideChat].map((t) => ({
        environmentId: t.environmentId,
        input: { threadId: t.id, visitedAt: localVisit },
      })),
    );
  });
});
