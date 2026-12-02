import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestDetailView,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const linkState = vi.hoisted(() => ({
  openLink: vi.fn(async () => {}),
  useOpenLink: vi.fn(),
}));
vi.mock(import("~/browser/useOpenLink"), () => ({
  useOpenLink: (threadRef: unknown) => {
    linkState.useOpenLink(threadRef);
    return linkState.openLink;
  },
}));

import { act, render } from "../../../test/render";
import "../../index.css";
import { PullRequestTimelineTab } from "./PullRequestTimelineTab";

const COMMITS = 2000;

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Huge pull request",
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
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: Array.from({ length: COMMITS }, (_, index) => ({
    oid: `${index.toString(16).padStart(7, "0")}${"0".repeat(33)}`,
    messageHeadline: `Commit number ${index}`,
    committedDate: new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString(),
  })),
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: true,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: false, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

it("mounts only the timeline rows near the viewport of a huge pull request", async () => {
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={detail}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await expect.element(screen.getByText("Commit number 0")).toBeVisible();
  const mounted = screen.container.querySelectorAll("button").length;
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThan(COMMITS / 10);
});

it.each(["review", "issue-comment", "resolved-reply"] as const)(
  "reveals a linked %s below the virtual viewport",
  async (kind) => {
    const url = `${detail.url}#${kind === "review" ? "pullrequestreview-123" : kind === "issue-comment" ? "issuecomment-123" : "discussion_r123"}`;
    const linkedDetail: PullRequestDetailView = {
      ...detail,
      comments:
        kind === "resolved-reply"
          ? []
          : [
              {
                id: "linked",
                kind,
                author: detail.author,
                body: "Linked reply",
                createdAt: "2026-10-01T00:00:00Z",
                url,
                path: null,
                reviewState: kind === "review" ? "CHANGES_REQUESTED" : null,
              },
            ],
      reviewThreads:
        kind !== "resolved-reply"
          ? []
          : [
              {
                id: "thread",
                path: "src/test.ts",
                line: 5,
                side: "right",
                isResolved: true,
                isOutdated: false,
                comments: [
                  {
                    id: "root",
                    author: detail.author,
                    body: "Root comment",
                    createdAt: "2026-10-01T00:00:00Z",
                    url: `${detail.url}#discussion_r122`,
                  },
                  {
                    id: "reply",
                    author: detail.author,
                    body: "Linked reply",
                    createdAt: "2026-10-01T00:01:00Z",
                    url,
                  },
                ],
              },
            ],
    };
    const settled = vi.fn();
    await using screen = await render(
      <div style={{ height: 600 }}>
        <PullRequestTimelineTab
          scrollerRef={() => {}}
          detail={linkedDetail}
          environmentId={EnvironmentId.make("environment")}
          reference={detail}
          order="oldest"
          onOpenCommit={() => {}}
          onRefresh={() => {}}
          revealUrl={url}
          onRevealSettled={settled}
        />
      </div>,
    );
    await expect.element(screen.getByText("Linked reply", { exact: true })).toBeVisible();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
    const target = screen.container.querySelector("[data-pr-link-target=true]");
    expect(target?.textContent).toContain("Linked reply");
    expect(document.activeElement).toBe(target);
    await screen.rerender(
      <div style={{ height: 600 }}>
        <PullRequestTimelineTab
          scrollerRef={() => {}}
          detail={linkedDetail}
          environmentId={EnvironmentId.make("environment")}
          reference={detail}
          order="oldest"
          onOpenCommit={() => {}}
          onRefresh={() => {}}
          onRevealSettled={settled}
        />
      </div>,
    );
    await expect.element(screen.getByText("Linked reply", { exact: true })).toBeVisible();
  },
);

it("gives each comment and review a heading for screen reader navigation", async () => {
  const commented: PullRequestDetailView = {
    ...detail,
    commits: [],
    comments: [
      {
        id: "review",
        kind: "review",
        author: { login: "bob", name: null, avatarUrl: null },
        body: "Looks good",
        createdAt: "2026-10-01T00:00:00Z",
        url: `${detail.url}#pullrequestreview-1`,
        path: null,
        reviewState: "APPROVED",
      },
      {
        id: "comment",
        kind: "issue-comment",
        author: { login: "alice", name: null, avatarUrl: null },
        body: "One question",
        createdAt: "2026-10-01T00:01:00Z",
        url: `${detail.url}#issuecomment-2`,
        path: null,
        reviewState: null,
      },
    ],
  };
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={commented}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await expect.element(screen.getByRole("heading", { name: /bob approved/i })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /1 comment/ }));
  await expect.element(screen.getByText("One question", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: /alice commented/ })).toBeVisible();
});

it("opens activity host links through the link-target setting", async () => {
  linkState.openLink.mockClear();
  linkState.useOpenLink.mockClear();
  const reviewUrl = `${detail.url}#pullrequestreview-1`;
  const commentUrl = `${detail.url}#issuecomment-2`;
  const threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread-1"),
  };
  const commented: PullRequestDetailView = {
    ...detail,
    commits: [],
    comments: [
      {
        id: "review",
        kind: "review",
        author: { login: "bob", name: null, avatarUrl: null },
        body: "Looks good",
        createdAt: "2026-10-01T00:00:00Z",
        url: reviewUrl,
        path: null,
        reviewState: "APPROVED",
      },
      {
        id: "comment",
        kind: "issue-comment",
        author: { login: "alice", name: null, avatarUrl: null },
        body: "One question",
        createdAt: "2026-10-01T00:01:00Z",
        url: commentUrl,
        path: null,
        reviewState: null,
      },
    ],
  };
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={commented}
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Open activity on host" }));
  expect(linkState.useOpenLink).toHaveBeenCalledWith(threadRef);
  expect(linkState.openLink).toHaveBeenLastCalledWith(reviewUrl, {
    event: expect.objectContaining({ metaKey: false, ctrlKey: false }),
  });

  await userEvent.click(screen.getByRole("button", { name: /1 comment/ }));
  const buttons = screen.getByRole("button", { name: "Open activity on host" }).all();
  await userEvent.click(buttons[1]!);
  expect(linkState.openLink).toHaveBeenLastCalledWith(commentUrl, {
    event: expect.objectContaining({ metaKey: false, ctrlKey: false }),
  });
});

it("returns focus to Edit comment when cancelling a comment edit", async () => {
  const editableDetail: PullRequestDetailView = {
    ...detail,
    commits: [],
    comments: [
      {
        id: "comment",
        kind: "issue-comment",
        author: detail.author,
        body: "Needs a test.",
        createdAt: "2026-10-01T00:00:00Z",
        url: `${detail.url}#issuecomment-1`,
        path: null,
        reviewState: null,
      },
    ],
    commentCount: 1,
    capabilities: { ...detail.capabilities, edit: { changeRequest: false, comment: true } },
  };
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={editableDetail}
        environmentId={EnvironmentId.make("environment")}
        reference={editableDetail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await userEvent.click(screen.getByRole("button", { name: /1 comment/ }));
  const edit = screen.getByRole("button", { name: "Edit comment" });
  await expect.element(edit).toBeInTheDocument();
  await act(() => (edit.element() as HTMLElement).focus());
  await userEvent.keyboard("{Enter}");
  const editor = screen.getByRole("textbox", { name: "Edit comment" });
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(editor).not.toBeInTheDocument();
  await expect.element(edit).toHaveFocus();
});
