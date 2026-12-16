import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { filterVisibleThreadListThreads, partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});

describe("filterVisibleThreadListThreads", () => {
  it("keeps every hop of a moved thread off the list when its continuation is on the Settled shelf", () => {
    const hop = (environmentId: string, id: string, to: string, toEnvironment: string) => ({
      ...shell(id, null),
      environmentId: EnvironmentId.make(environmentId),
      handoff: {
        state: "departed" as const,
        handoffId: `handoff-${id}`,
        environmentId: EnvironmentId.make(toEnvironment),
        label: toEnvironment,
        threadId: ThreadId.make(to),
      },
    });
    const first = hop("env-a", "first", "second", "env-b");
    const second = { ...hop("env-b", "second", "third", "env-c"), continuesSettledIn: "env-c:" };

    expect(filterVisibleThreadListThreads([first, second])).toEqual([]);
  });
});
