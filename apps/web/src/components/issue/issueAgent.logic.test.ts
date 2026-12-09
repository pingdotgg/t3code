import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture, type ThreadFixtureOverrides } from "../../test-fixtures";
import type { SidebarThreadSummary } from "../../types";
import { agentBadgeIndex, agentBadgeOf, linkedThreadsOf } from "./issueAgent.logic";

const item = {
  tracker: IssueTrackerKind.make("azure-devops"),
  host: "dev.azure.com",
  scope: "acme/Vantage",
  key: "7",
};

function thread(id: string, overrides: ThreadFixtureOverrides = {}): SidebarThreadSummary {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("env-1"),
    id: ThreadId.make(id),
    projectId: ProjectId.make("web"),
    updatedAt: "2026-03-20T10:00:00.000Z",
    ...overrides,
  });
}

const linked = (key = "7") =>
  ({
    issues: [
      {
        ...item,
        scope: "acme/vantage",
        key,
        projectId: ProjectId.make("web"),
        url: `https://dev.azure.com/acme/Vantage/_workitems/edit/${key}`,
        source: "manual",
        linkedAt: "2026-03-10T00:00:00.000Z",
        displayKey: `#${key}`,
        title: "Linked",
      },
    ],
  }) as unknown as ThreadFixtureOverrides;

const running = {
  runtime: {
    status: "running",
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-20T11:00:00.000Z",
  },
} as unknown as ThreadFixtureOverrides;

const completed = {
  latestRun: { status: "completed", runId: "run-1", completedAt: "2026-03-20T11:00:00.000Z" },
} as unknown as ThreadFixtureOverrides;

describe("linkedThreadsOf", () => {
  it("keeps live threads linked to the item, newest first", () => {
    const threads = [
      thread("old", linked()),
      thread("new", { ...linked(), updatedAt: "2026-03-21T10:00:00.000Z" }),
      thread("other", linked("8")),
      thread("archived", { ...linked(), archivedAt: "2026-03-20T00:00:00.000Z" }),
      thread("plain"),
    ];
    expect(linkedThreadsOf(threads, item).map((entry) => entry.id)).toEqual(["new", "old"]);
  });
});

describe("agentBadgeOf", () => {
  it("is nothing without linked threads or a finished run", () => {
    expect(agentBadgeOf([])).toBeNull();
    expect(agentBadgeOf([thread("idle", linked())])).toBeNull();
  });

  it("says done, running or waiting, waiting first", () => {
    const done = thread("done", { ...linked(), ...completed });
    const working = thread("working", { ...linked(), ...running });
    const asking = thread("asking", { ...linked(), hasPendingUserInput: true });
    expect(agentBadgeOf([done])).toBe("done");
    expect(agentBadgeOf([done, working])).toBe("running");
    expect(agentBadgeOf([done, working, asking])).toBe("waiting");
  });
});

describe("agentBadgeIndex", () => {
  it("reads each item's badge from the threads linked to it", () => {
    const badgeOf = agentBadgeIndex([
      thread("working", { ...linked(), ...running }),
      thread("other", { ...linked("8"), ...completed }),
    ]);
    expect(badgeOf(item)).toBe("running");
    expect(badgeOf({ ...item, key: "8" })).toBe("done");
    expect(badgeOf({ ...item, key: "9" })).toBeNull();
  });
});
