import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetailView } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { expect, it, vi } from "vite-plus/test";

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

import { render } from "../../../test/render";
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

it("comes back at the scroll position it left when remounted, as after a thread switch", async () => {
  const timeline = (scrollerRef: (node: HTMLElement | null) => void) => (
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={scrollerRef}
        detail={detail}
        // Its own environment: positions persist per pull request for the session.
        environmentId={EnvironmentId.make("remount-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>
  );
  {
    let scroller: HTMLElement | null = null;
    await using screen = await render(timeline((node) => (scroller = node ?? scroller)));
    await expect.element(screen.getByText("Commit number 0")).toBeVisible();
    scroller!.scrollTop = 4000;
    scroller!.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(scroller!.scrollTop).toBe(4000));
  }

  let remounted: HTMLElement | null = null;
  await using screen = await render(timeline((node) => (remounted = node ?? remounted)));
  await expect.element(screen.getByText(/Commit number/).first()).toBeVisible();
  await vi.waitFor(() => expect(remounted!.scrollTop).toBe(4000));
});

it("comes back with an opened conversation still open when remounted, as after a thread switch", async () => {
  const comments = Array.from({ length: 15 }, (_, index) => ({
    id: `${index}`,
    kind: "issue-comment" as const,
    author: { login: "teammate", name: null, avatarUrl: null },
    body: `Note ${index}`,
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
    url: `${detail.url}#issuecomment-${index}`,
    path: null,
    reviewState: null,
  }));
  const view = { ...detail, commits: [], comments, commentCount: comments.length };
  const timeline = (scrollerRef: (node: HTMLElement | null) => void) => (
    <div style={{ height: 300 }}>
      <PullRequestTimelineTab
        scrollerRef={scrollerRef}
        detail={view}
        // Its own environment: positions persist per pull request for the session.
        environmentId={EnvironmentId.make("disclosure-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>
  );
  {
    let scroller: HTMLElement | null = null;
    await using screen = await render(timeline((node) => (scroller = node ?? scroller)));
    await screen.getByText("15 comments", { exact: true }).click();
    await expect.element(screen.getByText("Note 14", { exact: true })).toBeInTheDocument();
    // The list measures the opened group after it renders.
    await vi.waitFor(() => expect(scroller!.scrollHeight).toBeGreaterThan(600));
    scroller!.scrollTop = 122;
    scroller!.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(scroller!.scrollTop).toBe(122));
  }

  let remounted: HTMLElement | null = null;
  await using screen = await render(timeline((node) => (remounted = node ?? remounted)));
  await expect.element(screen.getByText("Note 14", { exact: true })).toBeInTheDocument();
  await vi.waitFor(() => expect(remounted!.scrollTop).toBe(122));
});

it("keeps an unsaved comment edit when its row scrolls out of view or its group folds", async () => {
  const view: PullRequestDetailView = {
    ...detail,
    comments: [
      {
        id: "mine",
        kind: "issue-comment",
        author: detail.author,
        body: "Original words",
        createdAt: "2026-08-31T00:00:00Z",
        url: `${detail.url}#issuecomment-1`,
        path: null,
        reviewState: null,
      },
    ],
    commentCount: 1,
    capabilities: { ...detail.capabilities, edit: { changeRequest: false, comment: true } },
  };
  let scroller: HTMLElement | null = null;
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={(node) => (scroller = node ?? scroller)}
        detail={view}
        environmentId={EnvironmentId.make("edit-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await screen.getByText("1 comment", { exact: true }).click();
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = screen.getByRole("textbox", { name: "Edit comment" });
  await input.fill("Unsaved words");
  // The list already keeps the focused row mounted; focus leaves with a click elsewhere.
  await screen.getByText("Pull request opened", { exact: true }).click();

  scroller!.scrollTop = 20_000;
  await expect
    .element(screen.getByText("Commit number 0", { exact: true }))
    .not.toBeInTheDocument();
  scroller!.scrollTop = 0;

  await expect.element(input).toHaveValue("Unsaved words");

  await screen.getByText("1 comment", { exact: true }).click();
  await expect.element(input).not.toBeInTheDocument();
  await screen.getByText("1 comment", { exact: true }).click();
  await expect.element(input).toHaveValue("Unsaved words");
});

it("keeps an unsaved reply edit when its review thread folds", async () => {
  const view: PullRequestDetailView = {
    ...detail,
    commits: [],
    reviewThreads: [
      {
        id: "thread",
        path: "src/test.ts",
        line: 5,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: ["root", "reply"].map((id, index) => ({
          id,
          author: { login: index === 0 ? "teammate" : "author", name: null, avatarUrl: null },
          body: `Original ${id}`,
          createdAt: `2026-10-01T00:0${index}:00Z`,
          url: `${detail.url}#discussion_${id}`,
        })),
      },
    ],
    capabilities: { ...detail.capabilities, edit: { changeRequest: false, comment: true } },
  };
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={view}
        environmentId={EnvironmentId.make("thread-edit-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = screen.getByRole("textbox", { name: "Edit comment" });
  await input.fill("Unsaved reply");
  const fold = screen.getByRole("button", { name: /src\/test\.ts:5/ });
  await fold.click();
  await expect.element(input).not.toBeInTheDocument();
  await fold.click();
  await expect.element(input).toHaveValue("Unsaved reply");
});

it.each(["issue-comment", "resolved-reply", "unresolved-reply"] as const)(
  "reopens a linked %s after it was collapsed before remount while keeping ordinary remount collapses",
  async (kind) => {
    const isComment = kind === "issue-comment";
    const url = `${detail.url}#${isComment ? "issuecomment-456" : "discussion_r456"}`;
    const view: PullRequestDetailView = {
      ...detail,
      commits: [],
      comments: isComment
        ? [
            {
              id: "reopen-comment",
              kind: "issue-comment",
              author: detail.author,
              body: "Linked reply",
              createdAt: "2026-10-01T00:00:00Z",
              url,
              path: null,
              reviewState: null,
            },
          ]
        : [],
      commentCount: isComment ? 1 : 0,
      reviewThreads: isComment
        ? []
        : [
            {
              id: "reopen-thread",
              path: "src/test.ts",
              line: 5,
              side: "right",
              isResolved: kind === "resolved-reply",
              isOutdated: false,
              comments: [
                {
                  id: "reopen-root",
                  author: detail.author,
                  body: "Root comment",
                  createdAt: "2026-10-01T00:00:00Z",
                  url: `${detail.url}#discussion_r455`,
                },
                {
                  id: "reopen-reply",
                  author: detail.author,
                  body: "Linked reply",
                  createdAt: "2026-10-01T00:01:00Z",
                  url,
                },
              ],
            },
          ],
    };
    const environmentId = EnvironmentId.make(`reopened-link-${kind}-environment`);
    const renderTimeline = (revealUrl?: string, onRevealSettled?: (settledUrl: string) => void) => (
      <div style={{ height: 600 }}>
        <PullRequestTimelineTab
          scrollerRef={() => {}}
          detail={view}
          environmentId={environmentId}
          reference={detail}
          order="oldest"
          onOpenCommit={() => {}}
          onRefresh={() => {}}
          revealUrl={revealUrl}
          onRevealSettled={onRevealSettled}
        />
      </div>
    );
    const collapseButton = (screen: {
      getByText: (text: string, options: { exact: true }) => { click: () => Promise<void> };
      getByRole: (role: "button", options: { name: RegExp }) => { click: () => Promise<void> };
    }) =>
      isComment
        ? screen.getByText("1 comment", { exact: true })
        : screen.getByRole("button", { name: /src\/test\.ts:5/ });

    {
      const settled = vi.fn();
      await using screen = await render(renderTimeline(url, settled));
      await expect.element(screen.getByText("Linked reply", { exact: true })).toBeVisible();
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
      await screen.rerender(renderTimeline(undefined, settled));
      await collapseButton(screen).click();
      await expect
        .element(screen.getByText("Linked reply", { exact: true }))
        .not.toBeInTheDocument();
    }

    {
      const settled = vi.fn();
      await using screen = await render(renderTimeline(url, settled));
      await expect.element(screen.getByText("Linked reply", { exact: true })).toBeVisible();
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
      const target = screen.container.querySelector("[data-pr-link-target=true]");
      expect(target?.textContent).toContain("Linked reply");
      expect(document.activeElement).toBe(target);
      await screen.rerender(renderTimeline(undefined, settled));
      await collapseButton(screen).click();
      await expect
        .element(screen.getByText("Linked reply", { exact: true }))
        .not.toBeInTheDocument();
    }

    await using screen = await render(renderTimeline());
    await expect.element(screen.getByText("Pull request opened", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Linked reply", { exact: true })).not.toBeInTheDocument();
  },
);
