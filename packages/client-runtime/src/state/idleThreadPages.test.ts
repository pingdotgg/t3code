import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { startIdleThreadPageSaver, threadsThatWentIdle } from "./idleThreadPages.ts";
import { presentThreadShell, type EnvironmentThreadShell } from "./models.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("environment-1");
const now = "2026-06-01T01:00:00.000Z";

function thread(
  id: string,
  state: "working" | "idle",
  options: {
    readonly run?: string;
    readonly status?: "running" | "completed" | "failed" | "cancelled";
    readonly hasPendingApprovals?: boolean;
    readonly hasPendingUserInput?: boolean;
    readonly pendingSubagentRequest?: "approval" | "user_input" | null;
    readonly settled?: boolean;
    readonly snoozedUntil?: string;
  } = {},
) {
  const working = state === "working";
  const runId = RunId.make(options.run ?? "run-1");
  return {
    id: ThreadId.make(id),
    environmentId,
    hasActionableProposedPlan: false,
    hasPendingApprovals: options.hasPendingApprovals ?? false,
    hasPendingUserInput: options.hasPendingUserInput ?? false,
    pendingSubagentRequest: options.pendingSubagentRequest ?? null,
    interactionMode: "default" as const,
    settledOverride: options.settled ? ("settled" as const) : null,
    snoozedUntil: options.snoozedUntil ?? null,
    latestRun: {
      runId,
      status: options.status ?? (working ? ("running" as const) : ("completed" as const)),
      requestedAt: null,
      startedAt: null,
      completedAt: working ? null : "2026-06-01T00:30:00.000Z",
      assistantMessageId: null,
    },
    runtime: {
      status: working ? ("running" as const) : ("completed" as const),
      activeRunId: working ? runId : null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-06-01T00:00:00.000Z",
    },
  };
}

const ids = (result: ReturnType<typeof threadsThatWentIdle>) =>
  result.idle.map((ref) => ref.threadId);

describe("threadsThatWentIdle", () => {
  it("returns a thread only when it stops working after it was first seen", () => {
    const first = threadsThatWentIdle(
      new Map(),
      [thread("a", "working"), thread("b", "idle")],
      now,
    );
    expect(ids(first)).toEqual([]);

    const second = threadsThatWentIdle(
      first.seen,
      [thread("a", "idle"), thread("b", "idle"), thread("new", "idle")],
      now,
    );
    expect(ids(second)).toEqual(["a"]);

    expect(ids(threadsThatWentIdle(second.seen, [thread("a", "idle")], now))).toEqual([]);
  });

  it("waits for the run to finish while a guest request is pending", () => {
    const first = threadsThatWentIdle(new Map(), [thread("a", "working")], now);
    const waiting = threadsThatWentIdle(
      first.seen,
      [{ ...thread("a", "working"), pendingGuestMessageCount: 1 }],
      now,
    );
    expect(ids(waiting)).toEqual([]);
    expect(ids(threadsThatWentIdle(waiting.seen, [thread("a", "idle")], now))).toEqual(["a"]);
  });

  it("returns an idle thread whose run changed between updates", () => {
    const first = threadsThatWentIdle(new Map(), [thread("a", "idle", { run: "run-1" })], now);
    expect(
      ids(threadsThatWentIdle(first.seen, [thread("a", "idle", { run: "run-2" })], now)),
    ).toEqual(["a"]);
  });

  it("skips settled and snoozed threads", () => {
    const first = threadsThatWentIdle(
      new Map(),
      [thread("settled", "working"), thread("snoozed", "working"), thread("listed", "working")],
      now,
    );
    const second = threadsThatWentIdle(
      first.seen,
      [
        thread("settled", "idle", { settled: true }),
        thread("snoozed", "idle", { snoozedUntil: "2026-06-02T00:00:00.000Z" }),
        thread("listed", "idle"),
      ],
      now,
    );
    expect(ids(second)).toEqual(["listed"]);
  });

  it("saves a paused thread when the same run finishes between updates", () => {
    const paused = [
      thread("approval", "working", { hasPendingApprovals: true }),
      thread("input", "working", { hasPendingUserInput: true }),
      thread("subagent", "working", { pendingSubagentRequest: "approval" }),
    ];
    const first = threadsThatWentIdle(new Map(), paused, now);
    expect(ids(first)).toEqual([]);
    expect(ids(threadsThatWentIdle(first.seen, paused, now))).toEqual([]);

    const finished = [
      thread("approval", "idle", { status: "completed" }),
      thread("input", "idle", { status: "failed" }),
      thread("subagent", "idle", { status: "cancelled" }),
    ];
    const second = threadsThatWentIdle(first.seen, finished, now);
    expect(ids(second).sort()).toEqual(["approval", "input", "subagent"]);
    expect(ids(threadsThatWentIdle(second.seen, finished, now))).toEqual([]);
  });
});

describe("startIdleThreadPageSaver", () => {
  it("saves the finished page when a cached paused shell is replaced by the completed snapshot", () => {
    const runId = RunId.make("run-1");
    const completedAt = DateTime.makeUnsafe("2026-06-20T00:05:00.000Z");
    const paused = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      latestRunCompletedAt: null,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-1"),
        kind: "command",
        createdAt: v2Now,
      },
    });
    const completed = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: null,
      status: "completed",
      latestRunCompletedAt: completedAt,
      pendingRuntimeRequest: null,
    });
    const registry = AtomRegistry.make();
    const threadsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([paused]);
    const saved: Array<string> = [];
    const stop = startIdleThreadPageSaver({
      registry,
      threadsAtom,
      save: (ref) => saved.push(ref.threadId),
    });
    try {
      expect(saved).toEqual([]);
      registry.set(threadsAtom, [{ ...paused }]);
      expect(saved).toEqual([]);
      registry.set(threadsAtom, [completed]);
      expect(saved).toEqual([v2ThreadShell.id]);
      registry.set(threadsAtom, [{ ...completed }]);
      expect(saved).toEqual([v2ThreadShell.id]);
    } finally {
      stop();
    }
  });
});
