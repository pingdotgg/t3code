import {
  EnvironmentId,
  ThreadId,
  type PluginInitiativeBoard,
  type PluginInitiativeDecision,
  type PluginLiveDecision,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
  type PluginRunRole,
  type PluginRunRoleState,
} from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import {
  readThreadHasOpenDecision,
  useBoardEnvironments,
  useDispatchAttention,
  useDispatchDecisionCounts,
  useDispatchDecisionThreadKeys,
  useInitiativeBoard,
  useLiveInitiative,
  useThreadDispatchDecision,
  useThreadInitiative,
  useThreadRun,
  useUnthreadedDispatchDecisionTotal,
} from "./liveAtoms";

type LiveResult = AsyncResult.AsyncResult<PluginLiveState, string>;
type BoardResult = AsyncResult.AsyncResult<PluginInitiativeBoard, string>;

interface ShellFixture {
  readonly id: ThreadId;
  readonly latestUserMessageAt: DateTime.Utc | null;
  readonly latestUserAuthoredMessageAt?: DateTime.Utc | null;
}

const sources = vi.hoisted(() => new Map<string, Atom.Writable<LiveResult>>());
const threadSources = vi.hoisted(
  () => new Map<string, Atom.Writable<ReadonlyArray<ShellFixture>>>(),
);
const boardSources = vi.hoisted(() => new Map<string, Atom.Writable<BoardResult>>());

// Hooks run as plain functions here: a mounted atom keeps the previous snapshot the way a
// rendered component's subscription does.
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: <A>(atom: Atom.Atom<A>): A => {
    appAtomRegistry.mount(atom);
    return appAtomRegistry.get(atom);
  },
}));

vi.mock(import("~/rpc/pluginCards"), async (importOriginal) => ({
  ...(await importOriginal()),
  pluginLiveStateAtomFamily: (({ environmentId }: { environmentId: string }) =>
    sources.get(environmentId)!) as never,
  pluginInitiativeBoardAtomFamily: (({
    environmentId,
    input,
  }: {
    environmentId: string;
    input: { slug: string };
  }) => boardSources.get(JSON.stringify([environmentId, input.slug]))!) as never,
}));

vi.mock(import("~/state/threads"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    environmentThreadShells: {
      ...original.environmentThreadShells,
      environmentThreadsAtom: ((environmentId: string) => {
        let source = threadSources.get(environmentId);
        if (source === undefined) {
          source = Atom.make<ReadonlyArray<ShellFixture>>([]);
          threadSources.set(environmentId, source);
        }
        return source;
      }) as never,
    },
  };
});

const thread = ThreadId.make("chat-1");
let environmentCount = 0;

function newEnvironment() {
  const environmentId = EnvironmentId.make(`env-${++environmentCount}`);
  const source = Atom.make<LiveResult>(AsyncResult.initial());
  sources.set(environmentId, source);
  return {
    environmentId,
    deliver: (state: PluginLiveState) => appAtomRegistry.set(source, AsyncResult.success(state)),
    fail: (previous: PluginLiveState | null = null) =>
      appAtomRegistry.set(
        source,
        AsyncResult.fail("stream dropped", {
          previousSuccess:
            previous === null ? Option.none() : Option.some(AsyncResult.success(previous)),
        }),
      ),
  };
}

function initiative(overrides: Partial<PluginLiveInitiative> = {}): PluginLiveInitiative {
  return {
    slug: "alpha",
    title: "Alpha",
    closed: false,
    wave: { current: 1, total: 2, partsSettled: 1, partsTotal: 3 },
    settled: { count: 1, total: 4 },
    running: 2,
    openDecisions: 0,
    spend: { usd: 1.5, state: "exact" },
    orchestratorThreadId: thread,
    asOf: "2026-11-21T09:00:00Z",
    parts: [],
    ...overrides,
  };
}

function live(
  initiatives: ReadonlyArray<PluginLiveInitiative>,
  overrides: Partial<PluginLiveState> = {},
): PluginLiveState {
  return {
    asOf: "2026-11-21T09:00:00Z",
    initiatives,
    children: [],
    decisions: [],
    waitingThreadIds: [],
    ...overrides,
  };
}

function runRole(role: PluginRunRole, ...ids: string[]): PluginRunRoleState {
  const threadIds = ids.map((id) => ThreadId.make(id));
  return {
    role,
    threadIds,
    threadId: threadIds.at(-1) ?? null,
    sessionId: null,
    incarnation: threadIds.length,
    incarnations: threadIds.length,
    model: null,
    name: null,
    paneId: null,
    attachCommand: null,
  };
}

function run(overrides: Partial<PluginRun> = {}): PluginRun {
  return {
    slug: "alpha",
    dir: "/repo",
    state: "running",
    stateReason: null,
    stateAt: null,
    admission: "open",
    done: false,
    needsPersonCount: 0,
    flags: [],
    flagsAt: null,
    lastCheckIn: null,
    spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
    roles: {
      driver: runRole("driver", thread, "driver-current"),
      supervisor: runRole(
        "supervisor",
        "supervisor-first",
        "supervisor-middle",
        "supervisor-current",
      ),
    },
    messages: [],
    updatedAt: "2026-11-21T09:00:00Z",
    closedAt: null,
    ...overrides,
  };
}

function newBoardSource(environmentId: EnvironmentId, slug = "alpha") {
  const source = Atom.make<BoardResult>(AsyncResult.initial());
  boardSources.set(JSON.stringify([environmentId, slug]), source);
  return {
    read: () => useInitiativeBoard(environmentId, slug),
    deliver: (board: PluginInitiativeBoard) =>
      appAtomRegistry.set(source, AsyncResult.success(board)),
    fail: (error: string, previous: PluginInitiativeBoard | null = null) =>
      appAtomRegistry.set(
        source,
        AsyncResult.fail(error, {
          previousSuccess:
            previous === null ? Option.none() : Option.some(AsyncResult.success(previous)),
        }),
      ),
  };
}

function board(overrides: Partial<PluginInitiativeBoard> = {}): PluginInitiativeBoard {
  return {
    slug: "alpha",
    title: null,
    closed: false,
    startedAt: null,
    asOf: "2026-11-21T09:00:00Z",
    headline: { kind: "waiting", nextPart: null },
    parts: { settled: 0, total: 0 },
    spend: { usd: null, state: "unknown", ceilingUsd: null },
    currentWave: 0,
    waves: [],
    needsYou: [],
    ...overrides,
  };
}

describe("initiative board subscription lifecycle", () => {
  it("stays loading after live state arrives and becomes ready on the first board", () => {
    const env = newEnvironment();
    const source = newBoardSource(env.environmentId);
    expect(source.read()).toStrictEqual({ status: "loading", board: null, needsYou: [] });
    env.deliver(live([initiative()]));
    expect(source.read()).toStrictEqual({ status: "loading", board: null, needsYou: [] });

    const first = board();
    source.deliver(first);
    expect(source.read()).toStrictEqual({ status: "ready", board: first, needsYou: [] });
  });

  it("retains the latest board on repeated failures and replaces it on recovery", () => {
    const env = newEnvironment();
    const source = newBoardSource(env.environmentId);
    source.deliver(board());
    expect(source.read().status).toBe("ready");
    const latest = board({ title: "Alpha", asOf: "2026-11-21T09:01:00Z" });
    source.deliver(latest);
    expect(source.read().board).toBe(latest);

    source.fail("stream dropped", latest);
    expect(source.read()).toStrictEqual({ status: "unavailable", board: latest, needsYou: [] });
    source.fail("stream still unavailable");
    expect(source.read()).toStrictEqual({ status: "unavailable", board: latest, needsYou: [] });

    const recovered = board({ title: "Alpha updated", asOf: "2026-11-21T09:02:00Z" });
    source.deliver(recovered);
    expect(source.read()).toStrictEqual({ status: "ready", board: recovered, needsYou: [] });
  });

  it("uses the source's previous success when the board is first read after a failure", () => {
    const env = newEnvironment();
    const source = newBoardSource(env.environmentId);
    const previous = board();
    source.fail("stream dropped", previous);
    expect(source.read()).toStrictEqual({ status: "unavailable", board: previous, needsYou: [] });
  });

  it.each(["unknown initiative", "board service unavailable"])(
    "reports unavailable with no board after an initial %s failure",
    (error) => {
      const env = newEnvironment();
      const source = newBoardSource(env.environmentId);
      expect(source.read().status).toBe("loading");
      source.fail(error);
      expect(source.read()).toStrictEqual({ status: "unavailable", board: null, needsYou: [] });

      const first = board();
      source.deliver(first);
      expect(source.read()).toStrictEqual({ status: "ready", board: first, needsYou: [] });
    },
  );

  it("reuses the view and board when a duplicate payload arrives", () => {
    const env = newEnvironment();
    const source = newBoardSource(env.environmentId);
    const first = board();
    source.deliver(first);
    const firstView = source.read();

    source.deliver(structuredClone(first));
    const repeated = source.read();
    expect(repeated.board).toBe(first);
    expect(repeated).toBe(firstView);

    const refreshed = board({ asOf: "2026-11-21T09:01:00Z" });
    source.deliver(refreshed);
    expect(source.read()).toStrictEqual({ status: "ready", board: refreshed, needsYou: [] });
  });

  it("isolates concurrent subscriptions by both environment and slug", () => {
    const firstEnv = newEnvironment();
    const secondEnv = newEnvironment();
    const alpha = newBoardSource(firstEnv.environmentId);
    const beta = newBoardSource(firstEnv.environmentId, "beta");
    const remoteAlpha = newBoardSource(secondEnv.environmentId);
    expect(alpha.read().status).toBe("loading");
    expect(beta.read().status).toBe("loading");
    expect(remoteAlpha.read().status).toBe("loading");

    const betaBoard = board({ slug: "beta" });
    beta.deliver(betaBoard);
    const remoteBoard = board({ title: "Remote Alpha" });
    remoteAlpha.deliver(remoteBoard);
    alpha.fail("unknown initiative");
    expect(alpha.read()).toStrictEqual({ status: "unavailable", board: null, needsYou: [] });
    expect(beta.read()).toStrictEqual({ status: "ready", board: betaBoard, needsYou: [] });
    expect(remoteAlpha.read()).toStrictEqual({ status: "ready", board: remoteBoard, needsYou: [] });
  });

  it("updates the decision join when live state arrives or removes the chat", () => {
    const env = newEnvironment();
    const source = newBoardSource(env.environmentId);
    const decision: PluginInitiativeDecision = {
      cardId: "dispatch.decision:alpha",
      decisionId: "confirm-checkout",
      kind: "dispatch.decision",
      question: "Continue checkout?",
      part: "part-a",
      options: [],
      defaultKey: null,
      applyAfter: null,
      protection: null,
      needsPerson: false,
      raisedAt: "2026-11-21T09:00:00Z",
    };
    const first = board({ needsYou: [decision] });
    source.deliver(first);
    expect(source.read()).toStrictEqual({
      status: "ready",
      board: first,
      needsYou: [{ ...decision, threadId: null, answerableInPlace: false }],
    });

    env.deliver(
      live([], {
        decisions: [{ ...decision, dir: "/acme/app", initiative: "alpha", threadId: thread }],
      }),
    );
    expect(source.read()).toStrictEqual({
      status: "ready",
      board: first,
      needsYou: [{ ...decision, threadId: thread, answerableInPlace: true }],
    });

    source.fail("stream dropped");
    env.deliver(live([]));
    expect(source.read()).toStrictEqual({
      status: "unavailable",
      board: first,
      needsYou: [{ ...decision, threadId: null, answerableInPlace: false }],
    });
  });
});

it("useLiveInitiative returns null for an unknown slug and follows the matching live initiative", () => {
  const env = newEnvironment();
  const alpha = initiative();
  env.deliver(live([alpha]));
  expect(useLiveInitiative(env.environmentId, "missing")).toBeNull();
  expect(useLiveInitiative(env.environmentId, "alpha")).toBe(alpha);

  env.deliver(live([{ ...alpha, closed: true }]));
  expect(useLiveInitiative(env.environmentId, "alpha")).toBeNull();
});

describe("thread initiative subscription lifecycle", () => {
  it("shows nothing while loading, then the initiative once the first snapshot arrives", () => {
    const env = newEnvironment();
    expect(useThreadInitiative(env.environmentId, thread)).toBeNull();

    const first = initiative();
    env.deliver(live([first]));
    expect(useThreadInitiative(env.environmentId, thread)).toBe(first);
  });

  it("shows nothing for a chat in no open initiative", () => {
    const env = newEnvironment();
    env.deliver(
      live([
        initiative({ slug: "other", orchestratorThreadId: ThreadId.make("elsewhere") }),
        initiative({ slug: "done", closed: true }),
      ]),
    );
    expect(useThreadInitiative(env.environmentId, thread)).toBeNull();
  });

  it("shows nothing after a failure before any snapshot, then shows it once a resubscribed stream delivers one", () => {
    const env = newEnvironment();
    env.fail();
    expect(useThreadInitiative(env.environmentId, thread)).toBeNull();

    const first = initiative();
    env.deliver(live([first]));
    expect(useThreadInitiative(env.environmentId, thread)).toBe(first);
  });

  it("keeps the last values and their as-of time when the stream drops, and replaces them on the next snapshot", () => {
    const env = newEnvironment();
    const first = initiative({ asOf: "2026-11-21T09:00:00Z", running: 2 });
    const firstState = live([first]);
    env.deliver(firstState);
    expect(useThreadInitiative(env.environmentId, thread)).toBe(first);

    env.fail(firstState);
    expect(useThreadInitiative(env.environmentId, thread)).toBe(first);

    env.fail();
    expect(useThreadInitiative(env.environmentId, thread)).toBe(first);

    const next = initiative({ asOf: "2026-11-21T09:30:00Z", running: 0 });
    env.deliver(live([next]));
    expect(useThreadInitiative(env.environmentId, thread)).toBe(next);
  });

  it("drops the section when a later snapshot no longer lists the chat's initiative", () => {
    const env = newEnvironment();
    env.deliver(live([initiative()]));
    expect(useThreadInitiative(env.environmentId, thread)).not.toBeNull();

    env.deliver(live([initiative({ closed: true })]));
    expect(useThreadInitiative(env.environmentId, thread)).toBeNull();
  });
});

describe("thread run subscription lifecycle", () => {
  it.each([
    [thread, "driver"],
    ["driver-current", "driver"],
    ["supervisor-first", "supervisor"],
    ["supervisor-middle", "supervisor"],
    ["supervisor-current", "supervisor"],
  ])("resolves %s to its %s role after loading", (id, role) => {
    const env = newEnvironment();
    const threadId = ThreadId.make(id);
    expect(useThreadRun(env.environmentId, threadId)).toBeNull();

    const pair = run();
    const state = live([], {
      runs: [
        run({
          slug: "unrelated",
          roles: { driver: runRole("driver"), supervisor: runRole("supervisor") },
        }),
        pair,
      ],
    });
    env.deliver(state);
    expect(useThreadRun(env.environmentId, threadId)).toStrictEqual({
      run: pair,
      role,
      live: state,
    });
  });

  it.each([
    { name: "an absent runs list", state: live([]) },
    { name: "an empty runs list", state: live([], { runs: [] }) },
    { name: "an unrelated run", state: live([], { runs: [run()] }) },
  ])("resolves no unknown thread with $name", ({ state }) => {
    const env = newEnvironment();
    env.deliver(state);
    expect(useThreadRun(env.environmentId, ThreadId.make("unknown"))).toBeNull();
  });

  it("scopes matches to the specified environment and requires both IDs", () => {
    const local = newEnvironment();
    const remote = newEnvironment();
    const localRun = run();
    const remoteRun = run({
      roles: { driver: runRole("driver"), supervisor: runRole("supervisor", thread) },
    });
    const localState = live([], { runs: [localRun] });
    const remoteState = live([], { runs: [remoteRun] });
    local.deliver(localState);
    remote.deliver(remoteState);

    expect(useThreadRun(local.environmentId, thread)).toStrictEqual({
      run: localRun,
      role: "driver",
      live: localState,
    });
    expect(useThreadRun(remote.environmentId, thread)).toStrictEqual({
      run: remoteRun,
      role: "supervisor",
      live: remoteState,
    });
    expect(useThreadRun(null, thread)).toBeNull();
    expect(useThreadRun(local.environmentId, null)).toBeNull();
  });

  it("keeps the same answer across unrelated updates and a stream drop, then refreshes on a run change", () => {
    const env = newEnvironment();
    const pair = run();
    const state = live([], { runs: [pair] });
    env.deliver(state);
    const first = useThreadRun(env.environmentId, thread);
    expect(first).toStrictEqual({ run: pair, role: "driver", live: state });

    env.deliver(
      live([initiative({ slug: "unrelated" })], {
        asOf: "2026-11-21T09:01:00Z",
        runs: [structuredClone(pair)],
      }),
    );
    expect(useThreadRun(env.environmentId, thread)).toBe(first);

    env.fail();
    expect(useThreadRun(env.environmentId, thread)).toBe(first);

    const changed = { ...pair, needsPersonCount: 1 };
    const updated = live([], { runs: [changed] });
    env.deliver(updated);
    expect(useThreadRun(env.environmentId, thread)).toStrictEqual({
      run: changed,
      role: "driver",
      live: updated,
    });

    env.deliver(live([]));
    expect(useThreadRun(env.environmentId, thread)).toBeNull();
  });
});

describe("thread open decision subscription lifecycle", () => {
  it("is false while loading and after a failure before any snapshot, and follows the first snapshot", () => {
    const env = newEnvironment();
    expect(readThreadHasOpenDecision(env.environmentId, thread)).toBe(false);

    env.fail();
    expect(readThreadHasOpenDecision(env.environmentId, thread)).toBe(false);

    env.deliver(live([], { waitingThreadIds: [thread] }));
    expect(readThreadHasOpenDecision(env.environmentId, thread)).toBe(true);
  });

  it("keeps the last answer when the stream drops", () => {
    const env = newEnvironment();
    const state = live([], { waitingThreadIds: [thread] });
    env.deliver(state);
    env.fail(state);
    expect(readThreadHasOpenDecision(env.environmentId, thread)).toBe(true);
  });
});

describe("dispatch attention hooks", () => {
  const threadA = ThreadId.make("attention-a");
  const threadB = ThreadId.make("attention-b");
  const decision = (
    id: string,
    overrides: Partial<PluginLiveDecision> = {},
  ): PluginLiveDecision => ({
    cardId: `dispatch.decision:/repo#${id}`,
    decisionId: id,
    dir: "/repo",
    kind: "choice",
    question: `Question ${id}?`,
    initiative: "alpha",
    part: "core",
    threadId: threadA,
    needsPerson: true,
    raisedAt: "2026-11-21T09:00:00Z",
    applyAfter: null,
    waitsOnPerson: true,
    ...overrides,
  });
  const withDecisions = (
    decisions: ReadonlyArray<PluginLiveDecision>,
    overrides: Partial<PluginLiveState> = {},
  ) => live([], { decisions, ...overrides });
  const key = (environmentId: EnvironmentId, threadId: ThreadId) =>
    scopedThreadKey(scopeThreadRef(environmentId, threadId));

  it("sums the waiting decisions no thread can answer across environments", () => {
    const first = newEnvironment();
    const second = newEnvironment();
    first.deliver(
      withDecisions([
        decision("a1", { threadId: null }),
        decision("a2", { threadId: null }),
        decision("a3"),
      ]),
    );
    second.deliver(
      withDecisions([
        decision("b1", { threadId: null }),
        decision("b2", { threadId: null, waitsOnPerson: false }),
      ]),
    );
    const ids = [first.environmentId, second.environmentId];
    expect(useUnthreadedDispatchDecisionTotal(ids)).toBe(3);
    expect(useUnthreadedDispatchDecisionTotal([first.environmentId])).toBe(2);
    expect(useUnthreadedDispatchDecisionTotal([])).toBe(0);

    second.deliver(
      withDecisions([decision("b1", { threadId: null }), decision("b3", { threadId: null })]),
    );
    expect(useUnthreadedDispatchDecisionTotal(ids)).toBe(4);
  });

  it("counts an environment that has not delivered yet as zero", () => {
    const first = newEnvironment();
    const loading = newEnvironment();
    first.deliver(withDecisions([decision("a1", { threadId: null })]));
    expect(useUnthreadedDispatchDecisionTotal([first.environmentId, loading.environmentId])).toBe(
      1,
    );
  });

  it("returns the scoped key of each environment's thread with a waiting decision", () => {
    const first = newEnvironment();
    const second = newEnvironment();
    first.deliver(withDecisions([decision("a1", { threadId: threadA })]));
    second.deliver(withDecisions([decision("b1", { threadId: threadB })]));
    expect(
      useDispatchDecisionThreadKeys([first.environmentId, second.environmentId]),
    ).toStrictEqual(
      new Set([key(first.environmentId, threadA), key(second.environmentId, threadB)]),
    );
  });

  it("counts each thread's waiting decisions under its scoped key", () => {
    const first = newEnvironment();
    const second = newEnvironment();
    const ids = [first.environmentId, second.environmentId];
    first.deliver(
      withDecisions([
        decision("a1", { threadId: threadA }),
        decision("a2", { threadId: threadA }),
        decision("a3", { threadId: threadA, waitsOnPerson: false }),
        decision("a4", { threadId: null }),
      ]),
    );
    second.deliver(withDecisions([decision("b1", { threadId: threadB })]));
    const before = useDispatchDecisionCounts(ids);
    expect(before).toStrictEqual(
      new Map([
        [key(first.environmentId, threadA), 2],
        [key(second.environmentId, threadB), 1],
      ]),
    );

    second.deliver(
      withDecisions([decision("b1", { threadId: threadB, question: "Reworded?" })], {
        asOf: "2026-11-21T09:30:00Z",
      }),
    );
    expect(useDispatchDecisionCounts(ids)).toBe(before);
  });

  it("adds no key for an unthreaded or non-waiting decision", () => {
    const first = newEnvironment();
    const second = newEnvironment();
    first.deliver(withDecisions([decision("a1", { threadId: null })]));
    second.deliver(withDecisions([decision("b1", { threadId: threadB, waitsOnPerson: false })]));
    expect(useDispatchDecisionThreadKeys([first.environmentId, second.environmentId]).size).toBe(0);
  });

  it("keeps the same Set while membership is unchanged and replaces it when it changes", () => {
    const first = newEnvironment();
    const second = newEnvironment();
    const ids = [first.environmentId, second.environmentId];
    first.deliver(withDecisions([decision("a1", { threadId: threadA })]));
    second.deliver(withDecisions([decision("b1", { threadId: threadB })]));
    const before = useDispatchDecisionThreadKeys(ids);

    first.deliver(
      withDecisions(
        [
          decision("a1", { threadId: threadA, question: "Reworded?" }),
          decision("a2", { threadId: threadA }),
        ],
        { asOf: "2026-11-21T09:30:00Z" },
      ),
    );
    expect(useDispatchDecisionThreadKeys(ids)).toBe(before);

    second.deliver(withDecisions([]));
    const after = useDispatchDecisionThreadKeys(ids);
    expect(after).not.toBe(before);
    expect(after).toStrictEqual(new Set([key(first.environmentId, threadA)]));
  });

  it("answers a thread's oldest waiting decision and keeps it while another thread changes", () => {
    const env = newEnvironment();
    env.deliver(
      withDecisions([
        decision("a-new", { raisedAt: "2026-11-21T09:10:00Z" }),
        decision("a-old", { raisedAt: "2026-11-21T09:00:00Z" }),
        decision("b1", { threadId: threadB }),
      ]),
    );
    const before = useThreadDispatchDecision(env.environmentId, threadA);
    expect(before).toStrictEqual({
      cardId: "dispatch.decision:/repo#a-old",
      decisionId: "a-old",
      initiative: "alpha",
      question: "Question a-old?",
      raisedAt: "2026-11-21T09:00:00Z",
      moreCount: 1,
    });

    env.deliver(
      withDecisions(
        [
          decision("a-new", { raisedAt: "2026-11-21T09:10:00Z" }),
          decision("a-old", { raisedAt: "2026-11-21T09:00:00Z" }),
          decision("b1", { threadId: threadB, question: "Changed?" }),
        ],
        { asOf: "2026-11-21T09:45:00Z" },
      ),
    );
    expect(useThreadDispatchDecision(env.environmentId, threadA)).toBe(before);
    expect(useThreadDispatchDecision(env.environmentId, threadB)?.question).toBe("Changed?");
  });

  it("answers null for a thread without a waiting decision", () => {
    const env = newEnvironment();
    expect(useThreadDispatchDecision(env.environmentId, threadA)).toBeNull();
    env.deliver(withDecisions([decision("a1", { waitsOnPerson: false })]));
    expect(useThreadDispatchDecision(env.environmentId, threadA)).toBeNull();
    expect(useThreadDispatchDecision(env.environmentId, threadB)).toBeNull();
  });

  it("keeps answering from the last snapshot when the stream drops", () => {
    const env = newEnvironment();
    const state = withDecisions([decision("a1"), decision("u1", { threadId: null })]);
    env.deliver(state);
    expect(useThreadDispatchDecision(env.environmentId, threadA)?.decisionId).toBe("a1");
    env.fail(state);
    expect(useThreadDispatchDecision(env.environmentId, threadA)?.decisionId).toBe("a1");
    expect(useDispatchAttention(env.environmentId).unthreadedDecisionCount).toBe(1);
  });

  it("reads the whole attention for an environment", () => {
    const env = newEnvironment();
    env.deliver(withDecisions([decision("a1"), decision("u1", { threadId: null })]));
    const attention = useDispatchAttention(env.environmentId);
    expect(attention.unthreadedDecisionCount).toBe(1);
    expect([...attention.decisionByThreadId.keys()]).toStrictEqual([threadA]);
  });
});

describe("Board environments", () => {
  const shell = (id: string, authoredAt: string): ShellFixture => ({
    id: ThreadId.make(id),
    latestUserMessageAt: DateTime.makeUnsafe(authoredAt),
    latestUserAuthoredMessageAt: DateTime.makeUnsafe(authoredAt),
  });
  const setThreads = (environmentId: EnvironmentId, threads: ReadonlyArray<ShellFixture>) => {
    useBoardEnvironments([environmentId]);
    appAtomRegistry.set(threadSources.get(environmentId)!, threads);
  };

  it("reports each environment in the order asked, loading until its first snapshot", () => {
    const first = newEnvironment();
    const second = newEnvironment();
    const state = live([initiative()]);
    first.deliver(state);
    const environments = useBoardEnvironments([second.environmentId, first.environmentId]);
    expect(
      environments.map(({ environmentId, status, state }) => [environmentId, status, state]),
    ).toStrictEqual([
      [second.environmentId, "loading", null],
      [first.environmentId, "ready", state],
    ]);
  });

  it("keeps an environment's last snapshot after its stream drops", () => {
    const env = newEnvironment();
    const state = live([initiative()]);
    env.deliver(state);
    const ready = useBoardEnvironments([env.environmentId]);
    env.fail(state);
    expect(useBoardEnvironments([env.environmentId])).toBe(ready);
    expect(ready[0]).toMatchObject({ status: "ready", state });
  });

  it("is failed without a state when the stream fails before any snapshot", () => {
    const env = newEnvironment();
    env.fail();
    expect(useBoardEnvironments([env.environmentId])[0]).toMatchObject({
      status: "failed",
      state: null,
    });
  });

  it("maps the threads an initiative names to their newest person-authored message", () => {
    const env = newEnvironment();
    env.deliver(live([initiative({ orchestratorThreadId: thread })]));
    setThreads(env.environmentId, [
      shell("chat-1", "2026-11-20T10:00:00.000Z"),
      shell("unrelated", "2026-11-21T10:00:00.000Z"),
    ]);
    expect([...useBoardEnvironments([env.environmentId])[0]!.memberActivity]).toStrictEqual([
      [thread, "2026-11-20T10:00:00.000Z"],
    ]);
  });

  it("keeps the same answer when only an unnamed thread changes, and replaces it when a member does", () => {
    const env = newEnvironment();
    env.deliver(live([initiative({ orchestratorThreadId: thread })]));
    setThreads(env.environmentId, [shell("chat-1", "2026-11-20T10:00:00.000Z")]);
    const before = useBoardEnvironments([env.environmentId]);

    setThreads(env.environmentId, [
      shell("chat-1", "2026-11-20T10:00:00.000Z"),
      shell("unrelated", "2026-11-21T10:00:00.000Z"),
    ]);
    expect(useBoardEnvironments([env.environmentId])).toBe(before);

    setThreads(env.environmentId, [shell("chat-1", "2026-11-21T11:00:00.000Z")]);
    const after = useBoardEnvironments([env.environmentId]);
    expect(after).not.toBe(before);
    expect(after[0]!.memberActivity.get(thread)).toBe("2026-11-21T11:00:00.000Z");
  });
});
