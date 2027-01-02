import type { EnvironmentPullRequestEntry } from "@t3tools/client-runtime/pull-request-list-merge";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { PullRequestListGroups } from "./PullRequestListGroups";

const NOW = Date.parse("2027-01-02T08:33:00Z");
const SHARED_UPDATED_AT = "2027-01-02T07:58:00Z";

function entry(number: number, createdAt: string, title: string): EnvironmentPullRequestEntry {
  return {
    environmentId: EnvironmentId.make("env-1"),
    provider: SourceControlProviderKind.make("gitlab"),
    host: "gitlab.example.com",
    projectId: ProjectId.make("project-1"),
    projectTitle: "mmfinderpromotion",
    repository: "wxg-tad/mmfinderpromotion",
    number,
    title,
    url: `https://gitlab.example.com/wxg-tad/mmfinderpromotion/-/merge_requests/${number}`,
    author: { login: "alice", name: "Alice", avatarUrl: null },
    headBranch: `feat-${number}`,
    baseBranch: "master",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 12,
    deletions: 4,
    createdAt,
    updatedAt: SHARED_UPDATED_AT,
    viewerReviewRequested: false,
    labels: [],
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it("displays createdAt instead of updatedAt when showCreatedAt is enabled", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);

  const entries = [
    entry(5191, "2026-12-31T08:33:00Z", "Newest created MR"),
    entry(5180, "2026-12-29T08:33:00Z", "Older created MR"),
    entry(5146, "2026-12-27T08:33:00Z", "Oldest created MR"),
  ];
  const commonProps = {
    groups: [{ key: "all" as const, label: null, entries }],
    environmentLabels: null,
    query: "",
    selected: null,
    showProvider: true,
    statsRef: () => undefined,
    onSelect: () => undefined,
    onIntent: () => undefined,
    hostActionsOf: () => new Set<never>(),
    onActed: () => undefined,
    closingKeys: new Set<string>(),
    sweepingKeys: new Set<string>(),
    onCloseSweepStart: () => undefined,
  };

  await using screen = await render(
    <PullRequestListGroups {...commonProps} showCreatedAt={false} />,
  );

  await expect.element(screen.getByText("Newest created MR")).toBeVisible();
  expect(screen.getByText("35m ago", { exact: true }).elements()).toHaveLength(3);
  expect(screen.getByText("2d ago", { exact: true }).query()).toBeNull();

  await screen.rerender(<PullRequestListGroups {...commonProps} showCreatedAt />);

  await expect.element(screen.getByText("2d ago", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("4d ago", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("6d ago", { exact: true })).toBeVisible();
  expect(screen.getByText("35m ago", { exact: true }).query()).toBeNull();
});
