import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestDetail,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppSidebarLayout } from "../AppSidebarLayout";
import { RightPanelSheet } from "../RightPanelSheet";
import { PullRequestTitleEditor } from "./PullRequestTitleEditor";

const update = vi.hoisted(() => vi.fn());
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => update }));
vi.mock(import("../Sidebar"), () => ({ default: (() => null) as never }));

const detail: PullRequestDetail = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: false,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

it("Escape cancels the title edit without closing the right panel sheet", async () => {
  const onCloseSheet = vi.fn();
  await using _screen = await render(
    <RightPanelSheet animationDurationMs={0} open onClose={onCloseSheet}>
      <PullRequestTitleEditor
        environmentId={EnvironmentId.make("environment")}
        reference={{ projectId: detail.projectId, repository: "owner/repo", number: 1 }}
        pullRequestKey="owner/repo#1"
        detail={detail}
        canWriteSourceControl
      />
    </RightPanelSheet>,
  );
  const editTitleButton = page.getByRole("button", { name: "Edit title" });
  await act(() => (editTitleButton.element() as HTMLElement).click());
  const input = page.getByRole("textbox", { name: "Pull request title" });
  await expect.element(input).toHaveFocus();

  await userEvent.keyboard("{Escape}");
  await expect.element(input).not.toBeInTheDocument();
  await expect.element(editTitleButton).toHaveFocus();
  expect(onCloseSheet).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(input).not.toBeInTheDocument();
  await expect.element(editTitleButton).toHaveFocus();
  expect(onCloseSheet).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(onCloseSheet).not.toHaveBeenCalled();
  await expect.element(input).not.toBeInTheDocument();
  await expect.element(editTitleButton).toHaveFocus();

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(onCloseSheet).toHaveBeenCalledTimes(1));
});

it("Submitting the title returns focus to Edit title", async () => {
  update.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  await using _screen = await render(
    <PullRequestTitleEditor
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: detail.projectId, repository: "owner/repo", number: 1 }}
      pullRequestKey="owner/repo#1"
      detail={detail}
      canWriteSourceControl
    />,
  );
  const editTitleButton = page.getByRole("button", { name: "Edit title" });
  const input = page.getByRole("textbox", { name: "Pull request title" });

  for (const title of [null, "", "Renamed pull request"]) {
    await act(() => (editTitleButton.element() as HTMLElement).click());
    await expect.element(input).toHaveFocus();
    if (title !== null) {
      await userEvent.clear(input);
      if (title) await userEvent.type(input, title);
    }
    await userEvent.keyboard("{Enter}");
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(editTitleButton).toHaveFocus();
  }
  expect(update).toHaveBeenCalledOnce();
});

it("leaves IME Escape in the title editor to the composition", async () => {
  await using screen = await render(
    <AppSidebarLayout>
      <PullRequestTitleEditor
        environmentId={EnvironmentId.make("environment")}
        reference={{ projectId: detail.projectId, repository: "owner/repo", number: 1 }}
        pullRequestKey="owner/repo#1"
        detail={detail}
        canWriteSourceControl
      />
    </AppSidebarLayout>,
    { router: "/pull-requests" },
  );
  await act(() =>
    (page.getByRole("button", { name: "Edit title" }).element() as HTMLElement).click(),
  );
  const input = page.getByRole("textbox", { name: "Pull request title" });
  await expect.element(input).toHaveFocus();

  for (const composing of [{ isComposing: false, keyCode: 229 }, { isComposing: true }]) {
    const label = JSON.stringify({ key: "Escape", ...composing });
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      ...composing,
      bubbles: true,
      cancelable: true,
    });
    await act(() => input.element().dispatchEvent(event));
    expect(screen.router?.state.location.pathname, label).toBe("/pull-requests");
    expect(event.defaultPrevented, label).toBe(false);
    await expect.element(input).toBeVisible();
    await expect.element(input).toHaveFocus();
  }
});
