import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestDetailView,
} from "@t3tools/contracts";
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
import { userEvent } from "vite-plus/test/browser";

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
        order="oldest"
        onOpenCommit={() => {}}
      />
    </div>,
  );
  await expect.element(screen.getByText("Commit number 0")).toBeVisible();
  const mounted = screen.container.querySelectorAll("button").length;
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThan(COMMITS / 10);
});

it("opens sparse activity and keeps manual choices when more events arrive", async () => {
  const sparse: PullRequestDetailView = {
    ...detail,
    body: "The full pull request description.",
    commits: detail.commits.slice(0, 1),
    comments: [
      {
        id: "review",
        kind: "review",
        author: detail.author,
        body: "The full review text.",
        createdAt: detail.createdAt,
        url: null,
        path: null,
        reviewState: "APPROVED",
      },
    ],
  };
  const tab = (value: PullRequestDetailView) => (
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        detail={value}
        environmentId={EnvironmentId.make("sparse-environment")}
        order="oldest"
        onOpenCommit={() => {}}
      />
    </div>
  );
  await using screen = await render(tab(sparse));
  await expect.element(screen.getByRole("button", { name: "Hide review text" })).toBeVisible();
  await expect.element(screen.getByText(sparse.body)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hide review text" }));
  await screen.rerender(tab({ ...sparse, commits: detail.commits.slice(0, 2) }));
  await expect.element(screen.getByRole("button", { name: "Show review text" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Show review text" }));
  await screen.rerender(tab(sparse));
  await expect.element(screen.getByRole("button", { name: "Hide review text" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hide description" }));
  await screen.rerender(tab({ ...sparse, commits: detail.commits.slice(0, 2) }));
  await screen.rerender(tab(sparse));
  await expect.element(screen.getByRole("button", { name: "Show description" })).toBeVisible();
});

it("comes back at the scroll position it left when remounted, as after a thread switch", async () => {
  const timeline = (scrollerRef: (node: HTMLElement | null) => void) => (
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={scrollerRef}
        detail={detail}
        // Its own environment: positions persist per pull request for the session.
        environmentId={EnvironmentId.make("remount-environment")}
        order="oldest"
        onOpenCommit={() => {}}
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

it("comes back with an opened review body still open when remounted, as after a thread switch", async () => {
  const reviewBody = Array.from({ length: 20 }, (_, index) => `Review paragraph ${index}`).join(
    "\n\n",
  );
  const view: PullRequestDetailView = {
    ...detail,
    commits: detail.commits.slice(0, 4),
    comments: [
      {
        id: "review-1",
        kind: "review",
        author: { login: "teammate", name: null, avatarUrl: null },
        body: reviewBody,
        createdAt: new Date(Date.UTC(2026, 9, 1, 0, 1)).toISOString(),
        url: `${detail.url}#pullrequestreview-1`,
        path: null,
        reviewState: "APPROVED",
      },
    ],
    commentCount: 1,
  };
  const timeline = (scrollerRef: (node: HTMLElement | null) => void) => (
    <div style={{ height: 300 }}>
      <PullRequestTimelineTab
        scrollerRef={scrollerRef}
        detail={view}
        // Its own environment: positions persist per pull request for the session.
        environmentId={EnvironmentId.make("disclosure-environment")}
        order="oldest"
        onOpenCommit={() => {}}
      />
    </div>
  );
  {
    let scroller: HTMLElement | null = null;
    await using screen = await render(timeline((node) => (scroller = node ?? scroller)));
    await screen.getByRole("button", { name: "Show review text" }).click();
    await expect
      .element(screen.getByText("Review paragraph 19", { exact: true }))
      .toBeInTheDocument();
    // The list measures the opened review body after it renders.
    await vi.waitFor(() => expect(scroller!.scrollHeight).toBeGreaterThan(600));
    scroller!.scrollTop = 122;
    scroller!.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(scroller!.scrollTop).toBe(122));
  }

  let remounted: HTMLElement | null = null;
  await using screen = await render(timeline((node) => (remounted = node ?? remounted)));
  await expect
    .element(screen.getByText("Review paragraph 19", { exact: true }))
    .toBeInTheDocument();
  await vi.waitFor(() => expect(remounted!.scrollTop).toBe(122));
});
