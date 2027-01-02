import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import { ThreadLinkedIssueBadgeControl, ThreadRowLeadingStatus } from "./ThreadStatusIndicators";
import { InlineButton } from "./ui/button";

const environmentId = EnvironmentId.make("environment-test");

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProject: () => null,
  useServerConfigEnvironmentIds: () => new Set([environmentId]),
}));

it("updates palette PR status from linked snapshots without a legacy link or branch PR", async () => {
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "example/repo",
    number: 7,
    url: "https://github.com/example/repo/pull/7",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00Z",
    stack: null,
    snapshot: {
      state: "merged",
      title: "Linked change",
      headBranch: "deleted-branch",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-01-03T00:00:00Z",
    },
  };
  const row = (pullRequest: ThreadPullRequestLink) => (
    <AppAtomRegistryProvider>
      <ThreadRowLeadingStatus
        thread={makeThreadFixture({
          environmentId,
          linkedPullRequest: null,
          branchPullRequest: null,
          pullRequests: [pullRequest],
        })}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(row(link));
  await expect.element(screen.getByLabelText("PR #7 - Merged: Linked change")).toBeVisible();
  await expect.element(screen.getByLabelText("PR #7, status pending")).not.toBeInTheDocument();

  await screen.rerender(row({ ...link, snapshot: null }));
  await expect.element(screen.getByLabelText("PR #7, status pending")).toBeVisible();
  await expect
    .element(screen.getByLabelText("PR #7 - Merged: Linked change"))
    .not.toBeInTheDocument();

  await screen.rerender(
    row({ ...link, snapshot: { ...link.snapshot!, state: "open", isDraft: true } }),
  );
  await expect.element(screen.getByLabelText("PR #7 - Draft: Linked change")).toBeVisible();
  await expect.element(screen.getByLabelText("PR #7, status pending")).not.toBeInTheDocument();
});

it("a modified click on a single-issue badge opens the issue, a plain click the linked items", async () => {
  const issue: ThreadIssueLink = {
    projectId: ProjectId.make("project-test"),
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "WEB",
    key: "WEB-123",
    url: "https://linear.app/example/issue/WEB-123/add-keyboard-support",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: "WEB-123",
    title: "Add keyboard support",
  };
  const onOpenList = vi.fn();
  const badge = (issues: ReadonlyArray<ThreadIssueLink>) => (
    <AppAtomRegistryProvider>
      <ThreadLinkedIssueBadgeControl
        render={<InlineButton />}
        environmentId={environmentId}
        threadRef={scopeThreadRef(environmentId, ThreadId.make("thread-test"))}
        issues={issues}
        liveStatus={false}
        onOpenList={onOpenList}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(badge([issue]));
  // Registered on the React root after mount, so it runs after React's own click handler and keeps
  // Chromium from opening a real tab.
  const clicksPrevented: boolean[] = [];
  screen.container.addEventListener("click", (event) => {
    clicksPrevented.push(event.defaultPrevented);
    event.preventDefault();
  });

  const link = screen.getByRole("link", { name: "Issue WEB-123: Add keyboard support" });
  await expect.element(link).toHaveAttribute("href", issue.url);
  await expect.element(link).toHaveAttribute("target", "_blank");
  for (const modifier of [
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
  ]) {
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier });
    await act(() => link.element().dispatchEvent(click));
    expect(clicksPrevented.splice(0), JSON.stringify(modifier)).toEqual([false]);
  }
  expect(onOpenList).not.toHaveBeenCalled();

  await userEvent.click(link);
  expect(clicksPrevented).toEqual([true]);
  expect(onOpenList).toHaveBeenCalledTimes(1);

  await screen.rerender(badge([issue, { ...issue, key: "WEB-124", displayKey: "WEB-124" }]));
  await userEvent.click(screen.getByRole("button", { name: "2 linked issues" }));
  expect(onOpenList).toHaveBeenCalledTimes(2);
});
