import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-react-native";
import { expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../test-fixtures";
import {
  activeBuildOverview,
  createBuildsAtom,
  createSidebarAttentionAtom,
} from "./mobileActivity";

it("counts listed requests and unread completions once, dropping them as they are handled", () => {
  const registry = AtomRegistry.make();
  const before = "2026-01-01T00:00:00.000Z";
  const after = "2026-01-01T00:01:00.000Z";
  const finished = makeThreadShellFixture({
    lastVisitedAt: before,
    latestRun: {
      runId: RunId.make("run"),
      status: "completed",
      requestedAt: before,
      startedAt: before,
      completedAt: after,
      assistantMessageId: null,
    },
  });
  const request = makeThreadShellFixture({
    id: ThreadId.make("request"),
    hasPendingApprovals: true,
    hasPendingUserInput: true,
  });
  const nested = makeThreadShellFixture({
    id: ThreadId.make("child"),
    hasPendingApprovals: true,
    lineage: {
      rootThreadId: finished.id,
      parentThreadId: finished.id,
      relationshipToParent: "fork",
      sideChat: true,
    },
  });
  const threads = Atom.make([request, finished, nested]);
  const attention = createSidebarAttentionAtom({
    quietThreadShellsAtom: threads,
    delegatedUnderParentAtom: Atom.make(new Set<string>()),
  });
  try {
    expect(registry.get(attention)).toEqual({ total: 2, done: 1, failed: 0 });
    registry.set(threads, [
      { ...finished, lastVisitedAt: after },
      { ...request, settledOverride: "settled" },
      nested,
    ]);
    expect(registry.get(attention)).toBeNull();
  } finally {
    registry.dispose();
  }
});

it("combines unfiltered progress across connected hosts and removes stale builds on disconnect", () => {
  const registry = AtomRegistry.make();
  const laptop = EnvironmentId.make("laptop");
  const remote = EnvironmentId.make("remote");
  const connected = Atom.make([laptop, remote]);
  const task: ProgressTaskSnapshot = {
    id: "build",
    label: "Release",
    source: "terminal",
    threadId: "owner",
    terminalId: null,
    detail: null,
    percent: 40,
    current: null,
    total: null,
    unit: null,
    state: "normal",
    etaSeconds: 80,
    lanes: [],
    startedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:01Z",
  };
  const localTask = Atom.make(AsyncResult.success({ tasks: [task] }));
  const remoteTask = Atom.make(
    AsyncResult.success({
      tasks: [
        {
          ...task,
          percent: 80,
          etaSeconds: 520,
          lanes: [{ ...task, id: "link" }],
          resources: { cpuPercent: 70, memoryBytes: 1024 },
        },
        { ...task, id: "old", state: "completed" as const },
      ],
    }),
  );
  const builds = createBuildsAtom(connected, ({ environmentId, input }) => {
    expect(input).toEqual({});
    return environmentId === laptop ? localTask : remoteTask;
  });
  const overview = () => activeBuildOverview(registry.get(builds), mSource);
  try {
    const { groups, summary } = overview();
    expect(groups.map((group) => group.environmentId)).toEqual([laptop, remote]);
    expect(summary?.compact).toBe("2 builds · 1 lane · 60%");
    expect(summary?.title).toContain("ETA 8m 40s");
    expect(summary?.title).toContain("CPU");
    expect(summary?.title).toContain("RAM");
    registry.set(connected, [laptop]);
    expect(overview().summary?.compact).toBe("1 build · 40%");
    registry.set(localTask, AsyncResult.success({ tasks: [{ ...task, state: "completed" }] }));
    expect(overview().summary).toBeNull();
  } finally {
    registry.dispose();
  }
});
