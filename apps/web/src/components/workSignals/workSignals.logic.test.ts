import { EnvironmentId, IssueTrackerKind, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { threadSignals, workSignalsJson } from "./workSignals.logic";

function thread(id: string, overrides: ThreadFixtureOverrides = {}): SidebarThreadSummary {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("env-1"),
    id: ThreadId.make(id),
    projectId: ProjectId.make("web"),
    title: `Thread ${id}`,
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  });
}

const linkedTo = (key: string, tracker = "azure-devops") =>
  ({
    issues: [
      {
        tracker: IssueTrackerKind.make(tracker),
        host: "dev.azure.com",
        scope: "acme/vantage",
        key,
        projectId: ProjectId.make("web"),
        url: `https://dev.azure.com/acme/Vantage/_workitems/edit/${key}`,
        source: "manual",
        linkedAt: "2026-11-30T00:00:00.000Z",
        displayKey: `#${key}`,
        title: "Linked",
      },
    ],
  }) as unknown as ThreadFixtureOverrides;

describe("threadSignals", () => {
  it("keeps live threads linked to Azure DevOps items, newest first, with their status", () => {
    const signals = threadSignals([
      thread("a", linkedTo("7")),
      thread("b", {
        ...linkedTo("8"),
        hasPendingUserInput: true,
        updatedAt: "2026-12-02T10:00:00.000Z",
      }),
      thread("plain"),
      thread("github", linkedTo("9", "github")),
      thread("gone", { ...linkedTo("7"), archivedAt: "2026-12-01T00:00:00.000Z" }),
    ]);
    expect(signals).toEqual([
      {
        title: "Thread b",
        status: "waiting",
        lastActivity: "2026-12-02T10:00:00.000Z",
        items: ["#8"],
      },
      {
        title: "Thread a",
        status: "idle",
        lastActivity: "2026-12-01T10:00:00.000Z",
        items: ["#7"],
      },
    ]);
  });
});

describe("workSignalsJson", () => {
  it("says why git is missing rather than leaving it out", () => {
    expect(
      JSON.parse(workSignalsJson({ git: null, gitError: "No checkout", threads: [] })),
    ).toEqual({ git: { unavailable: "No checkout" }, agentThreads: [] });
  });
});
