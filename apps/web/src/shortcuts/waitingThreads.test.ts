import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  isThreadWaiting,
  nextWaitingThread,
  orderJumpCandidates,
  threadShellKey,
} from "./waitingThreads";

const liveDecisionKeys = vi.hoisted(() => new Set<string>());
const readDecisionKeys = vi.hoisted(() => vi.fn());
const livePairWaitingKeys = vi.hoisted(() => new Map<string, "input" | "decision">());
const readPairWaitingKeys = vi.hoisted(() => vi.fn());

vi.mock(import("../pluginCards/live/liveAtoms"), () => ({
  readDispatchDecisionThreadKeys: readDecisionKeys,
}));

vi.mock(import("../components/chat/pair/pairState"), () => ({
  readDispatchPairWaitingThreadKeys: readPairWaitingKeys,
}));

beforeEach(() => {
  livePairWaitingKeys.clear();
  readPairWaitingKeys.mockReset();
  readPairWaitingKeys.mockImplementation(() => livePairWaitingKeys);
  liveDecisionKeys.clear();
  readDecisionKeys.mockReset();
  readDecisionKeys.mockImplementation(() => liveDecisionKeys);
});

const COMPLETED_AT = "2026-03-01T12:00:00.000Z";
const BEFORE_COMPLETION = "2026-03-01T11:00:00.000Z";
const AFTER_COMPLETION = "2026-03-01T13:00:00.000Z";

type ShellOverrides = Omit<Partial<EnvironmentThreadShell>, "id"> & { readonly id: string };

function shell({ id, ...overrides }: ShellOverrides): EnvironmentThreadShell {
  return {
    environmentId: EnvironmentId.make("env"),
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    createdAt: "2026-01-01T00:00:00.000Z",
    unsettledAt: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    archivedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    ...overrides,
  } as EnvironmentThreadShell;
}

function finishedRun(status: "completed" | "interrupted" | "cancelled" | "failed") {
  return {
    runId: RunId.make("run"),
    status,
    requestedAt: null,
    startedAt: null,
    completedAt: COMPLETED_AT,
    assistantMessageId: null,
  };
}

const NO_LOCAL = { localLastVisitedAt: undefined, decisionThreadKeys: new Set<string>() };

function runtime(status: string, lastErrorClass?: string): EnvironmentThreadShell["runtime"] {
  return { status, lastErrorClass } as unknown as EnvironmentThreadShell["runtime"];
}

interface WaitingCase {
  readonly name: string;
  readonly thread: Partial<EnvironmentThreadShell>;
  readonly local?: string;
  readonly decisionsOn?: ReadonlyArray<string>;
}

describe("isThreadWaiting", () => {
  const waiting: ReadonlyArray<WaitingCase> = [
    { name: "a pending approval", thread: { hasPendingApprovals: true } },
    { name: "a pending subagent approval", thread: { pendingSubagentRequest: "approval" } },
    { name: "a pending question", thread: { hasPendingUserInput: true } },
    { name: "a pending subagent question", thread: { pendingSubagentRequest: "user_input" } },
    { name: "a guest request", thread: { pendingGuestMessageCount: 1 } },
    { name: "a dispatch decision on this chat", thread: {}, decisionsOn: ["env:t"] },
    {
      name: "a dispatch decision on this chat in another environment",
      thread: { environmentId: EnvironmentId.make("env-b") },
      decisionsOn: ["env-b:t"],
    },
    {
      name: "a dispatch decision on a usage limited chat",
      thread: { runtime: runtime("failed", "usage_limit") },
      decisionsOn: ["env:t"],
    },
    {
      name: "a failure newer than the server visit",
      thread: {
        runtime: runtime("failed"),
        latestRun: finishedRun("failed"),
        lastVisitedAt: BEFORE_COMPLETION,
      },
    },
    {
      name: "a failure in a thread never visited",
      thread: { runtime: runtime("failed"), latestRun: finishedRun("failed") },
    },
    {
      name: "a failed runtime with no failed run to date it",
      thread: { runtime: runtime("failed") },
    },
    {
      name: "a failure newer than an older local visit when the server field is absent",
      thread: { runtime: runtime("failed"), latestRun: finishedRun("failed") },
      local: BEFORE_COMPLETION,
    },
    {
      name: "a failure whose server visit is null, which wins over a newer local visit",
      thread: {
        runtime: runtime("failed"),
        latestRun: finishedRun("failed"),
        lastVisitedAt: null,
      },
      local: AFTER_COMPLETION,
    },
  ];

  const notWaiting: ReadonlyArray<WaitingCase> = [
    { name: "nothing pending and no run", thread: {} },
    {
      name: "a usage limit",
      thread: {
        runtime: runtime("failed", "usage_limit"),
        latestRun: finishedRun("failed"),
        lastVisitedAt: BEFORE_COMPLETION,
      },
    },
    {
      name: "an unseen finished turn",
      thread: { latestRun: finishedRun("completed"), lastVisitedAt: BEFORE_COMPLETION },
    },
    {
      name: "an unseen finished turn with no local visit",
      thread: { latestRun: finishedRun("completed") },
    },
    {
      name: "a failure older than the server visit",
      thread: {
        runtime: runtime("failed"),
        latestRun: finishedRun("failed"),
        lastVisitedAt: AFTER_COMPLETION,
      },
    },
    {
      name: "a failure visited at the same instant",
      thread: {
        runtime: runtime("failed"),
        latestRun: finishedRun("failed"),
        lastVisitedAt: COMPLETED_AT,
      },
    },
    {
      name: "a failure older than a local visit when the server field is absent",
      thread: { runtime: runtime("failed"), latestRun: finishedRun("failed") },
      local: AFTER_COMPLETION,
    },
    { name: "an idle runtime", thread: { runtime: runtime("idle") } },
    { name: "a running turn", thread: { runtime: runtime("running") } },
    {
      name: "a dispatch decision on another chat",
      thread: {},
      decisionsOn: ["env:other"],
    },
    {
      name: "a dispatch decision on a chat with this id in another environment",
      thread: {},
      decisionsOn: ["env-b:t"],
    },
  ];

  const contextFor = ({ local, decisionsOn = [] }: WaitingCase) => ({
    localLastVisitedAt: local,
    decisionThreadKeys: new Set(decisionsOn),
  });

  it.each(waiting)("is waiting on $name", (testCase) => {
    expect(isThreadWaiting(shell({ id: "t", ...testCase.thread }), contextFor(testCase))).toBe(
      true,
    );
  });

  it.each(notWaiting)("is not waiting on $name", (testCase) => {
    expect(isThreadWaiting(shell({ id: "t", ...testCase.thread }), contextFor(testCase))).toBe(
      false,
    );
  });

  it("is waiting on a planner whose pair waits on the person, whichever way", () => {
    for (const kind of ["input", "decision"] as const) {
      expect(
        isThreadWaiting(shell({ id: "t" }), {
          ...NO_LOCAL,
          pairWaitingThreadKeys: new Map([["env:t", kind]]),
        }),
      ).toBe(true);
    }
  });

  it("is not waiting on a chat when only another chat's pair waits", () => {
    expect(
      isThreadWaiting(shell({ id: "t" }), {
        ...NO_LOCAL,
        pairWaitingThreadKeys: new Map([["env:other", "input"]]),
      }),
    ).toBe(false);
  });

  it("reads the pair snapshot of the thread's own environment when no map is given", () => {
    livePairWaitingKeys.set("env:t", "input");
    expect(isThreadWaiting(shell({ id: "t" }), NO_LOCAL)).toBe(true);
    expect(readPairWaitingKeys).toHaveBeenCalledWith([EnvironmentId.make("env")]);
    livePairWaitingKeys.clear();
    expect(isThreadWaiting(shell({ id: "t" }), NO_LOCAL)).toBe(false);
  });

  it("counts a shell with only a pending approval set and none with nothing set", () => {
    expect(isThreadWaiting(shell({ id: "t", hasPendingApprovals: true }), NO_LOCAL)).toBe(true);
    expect(isThreadWaiting(shell({ id: "t" }), NO_LOCAL)).toBe(false);
  });

  it("counts a thread whose runtime field is missing, as partial shells have it", () => {
    const partial = { ...shell({ id: "t", hasPendingUserInput: true }) } as Record<string, unknown>;
    delete partial.runtime;
    expect(isThreadWaiting(partial as unknown as EnvironmentThreadShell, NO_LOCAL)).toBe(true);
    delete partial.hasPendingUserInput;
    expect(isThreadWaiting(partial as unknown as EnvironmentThreadShell, NO_LOCAL)).toBe(false);
  });

  describe("without decisions in the context", () => {
    const bare = { localLastVisitedAt: undefined };

    it("reads the live decisions of the thread's own environment", () => {
      liveDecisionKeys.add("env-b:t");
      const thread = shell({ id: "t", environmentId: EnvironmentId.make("env-b") });

      expect(isThreadWaiting(thread, bare)).toBe(true);
      expect(readDecisionKeys).toHaveBeenCalledExactlyOnceWith(["env-b"]);
    });

    it("is not waiting on a decision the live set holds for another environment", () => {
      liveDecisionKeys.add("env-b:t");

      expect(isThreadWaiting(shell({ id: "t" }), bare)).toBe(false);
    });

    it("still waits on approval, input, a guest request and an unseen failure while no decision is known", () => {
      const failure = {
        runtime: runtime("failed"),
        latestRun: finishedRun("failed"),
        lastVisitedAt: BEFORE_COMPLETION,
      };

      expect(isThreadWaiting(shell({ id: "a", hasPendingApprovals: true }), bare)).toBe(true);
      expect(isThreadWaiting(shell({ id: "b", hasPendingUserInput: true }), bare)).toBe(true);
      expect(isThreadWaiting(shell({ id: "c", pendingGuestMessageCount: 2 }), bare)).toBe(true);
      expect(isThreadWaiting(shell({ id: "d", ...failure }), bare)).toBe(true);
    });

    it("prefers decisions given in the context over the live read", () => {
      liveDecisionKeys.add("env:t");

      const given = { localLastVisitedAt: undefined, decisionThreadKeys: new Set<string>() };
      expect(isThreadWaiting(shell({ id: "t" }), given)).toBe(false);
      expect(readDecisionKeys).not.toHaveBeenCalled();
    });
  });
});

describe("orderJumpCandidates", () => {
  it("lists pinned threads first by pin order, then the rest newest first, without archived ones", () => {
    const ordered = orderJumpCandidates([
      shell({ id: "old", createdAt: "2026-01-01T00:00:00.000Z" }),
      shell({ id: "pin-b", pinnedAt: "2026-02-01T00:00:00.000Z", pinOrderKey: "b" }),
      shell({ id: "new", createdAt: "2026-02-01T00:00:00.000Z" }),
      shell({ id: "gone", createdAt: "2026-03-01T00:00:00.000Z", archivedAt: "2026-03-02" }),
      shell({ id: "pin-a", pinnedAt: "2026-02-02T00:00:00.000Z", pinOrderKey: "a" }),
      shell({
        id: "pin-gone",
        pinnedAt: "2026-02-03T00:00:00.000Z",
        pinOrderKey: "0",
        archivedAt: "2026-03-02",
      }),
    ]);

    expect(ordered.map((thread) => thread.id)).toEqual(["pin-a", "pin-b", "new", "old"]);
  });

  it("returns nothing for no threads", () => {
    expect(orderJumpCandidates([])).toEqual([]);
  });

  it("leaves out an archived chat even when it has an open dispatch decision", () => {
    const archived = shell({ id: "gone", archivedAt: "2026-03-02" });
    const withDecision = {
      localLastVisitedAt: undefined,
      decisionThreadKeys: new Set(["env:gone"]),
    };
    expect(isThreadWaiting(archived, withDecision)).toBe(true);

    const ordered = orderJumpCandidates([archived, shell({ id: "live" })]);
    expect(ordered.map((thread) => thread.id)).toEqual(["live"]);
  });
});

describe("nextWaitingThread", () => {
  const a = shell({ id: "a" });
  const b = shell({ id: "b" });
  const c = shell({ id: "c" });
  const d = shell({ id: "d" });
  const ordered = [a, b, c, d];
  const waitingIds =
    (...ids: string[]) =>
    (thread: EnvironmentThreadShell) =>
      ids.includes(thread.id);

  it("picks the first waiting thread strictly after the current one", () => {
    expect(nextWaitingThread(ordered, waitingIds("a", "c", "d"), threadShellKey(a))).toBe(c);
  });

  it("skips non-waiting threads between the current one and the next waiting one", () => {
    expect(nextWaitingThread(ordered, waitingIds("d"), threadShellKey(a))).toBe(d);
  });

  it("wraps to the start after the last thread", () => {
    expect(nextWaitingThread(ordered, waitingIds("a", "b"), threadShellKey(d))).toBe(a);
  });

  it("wraps past the end when only earlier threads wait", () => {
    expect(nextWaitingThread(ordered, waitingIds("b"), threadShellKey(c))).toBe(b);
  });

  it("visits each waiting thread in turn rather than returning to the same one", () => {
    const waiting = waitingIds("a", "c", "d");
    const visited: string[] = [];
    let current: string | null = threadShellKey(a);
    for (let press = 0; press < 4; press += 1) {
      const next = nextWaitingThread(ordered, waiting, current);
      visited.push(next?.id ?? "none");
      current = next === null ? null : threadShellKey(next);
    }
    expect(visited).toEqual(["c", "d", "a", "c"]);
  });

  it("starts at the first waiting thread when the current one is not in the list", () => {
    expect(nextWaitingThread(ordered, waitingIds("b", "c"), "env:elsewhere")).toBe(b);
    expect(nextWaitingThread(ordered, waitingIds("b", "c"), null)).toBe(b);
  });

  it("never returns the current thread, even when it is the only one waiting", () => {
    expect(nextWaitingThread(ordered, waitingIds("b"), threadShellKey(b))).toBeNull();
  });

  it("returns null when nothing waits or there are no threads", () => {
    expect(nextWaitingThread(ordered, waitingIds(), threadShellKey(a))).toBeNull();
    expect(nextWaitingThread([], waitingIds("a"), null)).toBeNull();
    expect(nextWaitingThread([], waitingIds("a"), threadShellKey(a))).toBeNull();
  });

  it("returns the lone other thread when two threads exist and the other waits", () => {
    expect(nextWaitingThread([a, b], waitingIds("a", "b"), threadShellKey(b))).toBe(a);
  });

  it("skips a decision that names a thread outside the candidates", () => {
    const decisionThreadKeys = new Set(["env:not-listed"]);
    const isWaiting = (thread: EnvironmentThreadShell) =>
      isThreadWaiting(thread, { localLastVisitedAt: undefined, decisionThreadKeys });

    expect(nextWaitingThread(ordered, isWaiting, threadShellKey(a))).toBeNull();
  });

  it("jumps to the thread a decision names and wraps back to it", () => {
    const decisionThreadKeys = new Set([threadShellKey(c)]);
    const isWaiting = (thread: EnvironmentThreadShell) =>
      isThreadWaiting(thread, { localLastVisitedAt: undefined, decisionThreadKeys });

    expect(nextWaitingThread(ordered, isWaiting, threadShellKey(a))).toBe(c);
    expect(nextWaitingThread(ordered, isWaiting, threadShellKey(d))).toBe(c);
  });
});
