import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  type DispatchPair,
  type DispatchPairSnapshot,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import {
  pairWaitingKind,
  readDispatchPairWaitingThreadKeys,
  useDispatchPairSnapshot,
  useDispatchPairWaitingThreadKeys,
  usePairForThread,
} from "./pairState";

type SnapshotResult = AsyncResult.AsyncResult<DispatchPairSnapshot, string>;

const sources = vi.hoisted(() => new Map<string, Atom.Writable<SnapshotResult>>());

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: <A>(atom: Atom.Atom<A>): A => {
    appAtomRegistry.mount(atom);
    return appAtomRegistry.get(atom);
  },
}));

vi.mock(import("@t3tools/client-runtime/state/dispatch-pair"), async (importOriginal) => ({
  ...(await importOriginal()),
  createDispatchPairEnvironmentAtoms: (() => ({
    snapshot: ({ environmentId }: { environmentId: string }) => sources.get(environmentId)!,
  })) as never,
}));

let environmentCount = 0;

function newEnvironment() {
  const environmentId = EnvironmentId.make(`pair-env-${++environmentCount}`);
  const source = Atom.make<SnapshotResult>(AsyncResult.initial());
  sources.set(environmentId, source);
  return {
    environmentId,
    deliver: (pairs: ReadonlyArray<DispatchPair>) =>
      appAtomRegistry.set(
        source,
        AsyncResult.success({ status: "ready", detail: "", pairs } satisfies DispatchPairSnapshot),
      ),
    fail: () => appAtomRegistry.set(source, AsyncResult.fail("stream dropped")),
  };
}

function pair(overrides: Partial<DispatchPair> = {}): DispatchPair {
  return {
    initiative: "notes-ux",
    title: "Notes UX",
    environmentId: null,
    parentThreadId: ThreadId.make("planner-chat"),
    dir: "/work/notes-ux",
    generation: 1,
    lifecycle: "running",
    stateReason: "",
    startedAt: null,
    closedAt: null,
    start: {
      ceilingUsd: 600,
      driverModel: "sonnet",
      supervisorModel: "opus",
      permissionMode: "auto",
      dir: "/work/notes-ux",
      statusPath: "status.md",
      donePath: "done.md",
      handoffPath: "handoff.md",
    },
    progress: { wave: 1, wavesTotal: 2, partsMerged: 0, partsTotal: 2, partsRunning: 1 },
    spend: {
      totalUsd: 84,
      ceilingUsd: 600,
      fraction: 0.14,
      nearCeiling: false,
      atCeiling: false,
      costState: "final",
      wavesUsd: 0,
      bySeat: { driver: 61, supervisor: 23 },
    },
    supervision: {
      paused: false,
      lastCheckinAt: null,
      lastWakeAt: null,
      nextDigestAt: null,
      wakePending: false,
    },
    restart: { seenAt: null, reconciledAt: null },
    seats: [],
    attention: [],
    decisions: [],
    notes: [],
    pendingIntents: 0,
    notNow: false,
    updatedAt: "2026-12-04T09:30:00.000Z",
    ...overrides,
  };
}

const ceilingAttention = {
  kind: "at-ceiling",
  part: "",
  detail: "",
  since: null,
  waitingOnPerson: true,
} as const;

const keyOf = (environmentId: EnvironmentId, threadId: string) =>
  scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(threadId)));

describe("pairWaitingKind", () => {
  it("is input for a proposed pair the person has not put off", () => {
    expect(pairWaitingKind(pair({ lifecycle: "proposed" }))).toBe("input");
  });

  it("is none for a proposed pair marked Not now", () => {
    expect(pairWaitingKind(pair({ lifecycle: "proposed", notNow: true }))).toBeNull();
  });

  it("is decision when an attention item waits on the person", () => {
    expect(pairWaitingKind(pair({ attention: [ceilingAttention] }))).toBe("decision");
  });

  it("is none for a running pair nobody waits on", () => {
    expect(pairWaitingKind(pair())).toBeNull();
  });

  it.each(["stopped", "settled", "declined"] as const)(
    "is none for a %s pair that still carries an attention item waiting on the person",
    (lifecycle) => {
      expect(pairWaitingKind(pair({ lifecycle, attention: [ceilingAttention] }))).toBeNull();
    },
  );

  it("is none for a running pair whose attention does not wait on the person", () => {
    expect(
      pairWaitingKind(pair({ attention: [{ ...ceilingAttention, waitingOnPerson: false }] })),
    ).toBeNull();
  });
});

describe("pair snapshot hooks", () => {
  it("has no snapshot while loading or after the subscription failed", () => {
    const env = newEnvironment();
    expect(useDispatchPairSnapshot(env.environmentId)).toBeNull();
    env.fail();
    expect(useDispatchPairSnapshot(env.environmentId)).toBeNull();
  });

  it("returns the delivered snapshot", () => {
    const env = newEnvironment();
    const p = pair();
    env.deliver([p]);
    expect(useDispatchPairSnapshot(env.environmentId)?.pairs).toStrictEqual([p]);
  });

  it("finds the pair a thread plans, and none for another thread", () => {
    const env = newEnvironment();
    const p = pair();
    env.deliver([p]);
    expect(usePairForThread(env.environmentId, ThreadId.make("planner-chat"))).toStrictEqual({
      pair: p,
      role: "planner",
    });
    expect(usePairForThread(env.environmentId, ThreadId.make("elsewhere"))).toBeNull();
  });

  it("has no pair for a thread before the snapshot arrives", () => {
    const env = newEnvironment();
    expect(usePairForThread(env.environmentId, ThreadId.make("planner-chat"))).toBeNull();
  });
});

describe("waiting thread keys", () => {
  it("keys the waiting planners of every environment by scoped thread key", () => {
    const a = newEnvironment();
    const b = newEnvironment();
    a.deliver([pair({ lifecycle: "proposed", parentThreadId: ThreadId.make("chat-a") })]);
    b.deliver([
      pair({ attention: [ceilingAttention], parentThreadId: ThreadId.make("chat-b") }),
      pair({ initiative: "quiet", parentThreadId: ThreadId.make("chat-quiet") }),
    ]);
    const keys = useDispatchPairWaitingThreadKeys([a.environmentId, b.environmentId]);
    expect(Object.fromEntries(keys)).toStrictEqual({
      [keyOf(a.environmentId, "chat-a")]: "input",
      [keyOf(b.environmentId, "chat-b")]: "decision",
    });
  });

  it.each(["stopped", "settled", "declined"] as const)(
    "does not count a %s pair that still carries an attention item waiting on the person",
    (lifecycle) => {
      const env = newEnvironment();
      env.deliver([pair({ lifecycle, attention: [ceilingAttention] })]);
      expect(useDispatchPairWaitingThreadKeys([env.environmentId]).size).toBe(0);
    },
  );

  it("skips a waiting pair that has no planner chat", () => {
    const env = newEnvironment();
    env.deliver([pair({ lifecycle: "proposed", parentThreadId: null })]);
    expect(useDispatchPairWaitingThreadKeys([env.environmentId]).size).toBe(0);
  });

  it("counts an environment whose snapshot has not arrived as having none", () => {
    const loaded = newEnvironment();
    const loading = newEnvironment();
    loaded.deliver([pair({ lifecycle: "proposed" })]);
    const keys = useDispatchPairWaitingThreadKeys([loading.environmentId, loaded.environmentId]);
    expect([...keys.keys()]).toStrictEqual([keyOf(loaded.environmentId, "planner-chat")]);
  });

  it("prefers decision when one planner has both an input and a decision pair", () => {
    const env = newEnvironment();
    env.deliver([
      pair({ initiative: "second", attention: [ceilingAttention] }),
      pair({ lifecycle: "proposed" }),
    ]);
    expect(
      useDispatchPairWaitingThreadKeys([env.environmentId]).get(
        keyOf(env.environmentId, "planner-chat"),
      ),
    ).toBe("decision");
  });

  it("keeps the same map while the answer does not change and replaces it when it does", () => {
    const env = newEnvironment();
    env.deliver([pair({ lifecycle: "proposed" })]);
    const first = useDispatchPairWaitingThreadKeys([env.environmentId]);
    env.deliver([pair({ lifecycle: "proposed", updatedAt: "2026-12-04T09:31:00.000Z" })]);
    expect(useDispatchPairWaitingThreadKeys([env.environmentId])).toBe(first);
    env.deliver([pair({ lifecycle: "proposed", notNow: true })]);
    expect(useDispatchPairWaitingThreadKeys([env.environmentId]).size).toBe(0);
  });

  it("reads the same answer outside React", () => {
    const env = newEnvironment();
    env.deliver([pair({ lifecycle: "proposed" })]);
    expect(
      readDispatchPairWaitingThreadKeys([env.environmentId]).get(
        keyOf(env.environmentId, "planner-chat"),
      ),
    ).toBe("input");
  });
});
