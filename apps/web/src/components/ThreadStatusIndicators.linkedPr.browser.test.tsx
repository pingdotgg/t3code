import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestSummary,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { UNDATED_PULL_REQUEST_UPDATED_AT } from "../state/pullRequests";
import { makeThreadFixture } from "../test-fixtures";
import { COMPOSER_PULL_REQUEST_DRAG_TYPE } from "./chat/composerMentionDrag";
import { ThreadPullRequestsPanel } from "./pullRequest/ThreadPullRequestsPanel";
import { ThreadRowLeadingStatus } from "./ThreadStatusIndicators";

const environmentId = EnvironmentId.make("environment-test");
const projectId = ProjectId.make("project-test");
const threadId = ThreadId.make("thread-test");
const github = SourceControlProviderKind.make("github");
const actor = (login: string) => ({ login, name: null, avatarUrl: null });

const state = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  summaries: new Map<number, PullRequestSummary>(),
}));

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProject: () => null,
  useProjects: () => [],
  useThreadShell: () => state.thread,
  useServerConfigs: (() =>
    new Map([
      [environmentId, { environment: { capabilities: { threadPullRequests: true } } }],
    ])) as never,
}));

vi.mock(import("../state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useSharedPullRequestSummary: (envId, reference, options) => {
      const actualSummary = actual.useSharedPullRequestSummary(envId, reference, options);
      return reference === null
        ? actualSummary
        : (state.summaries.get(reference.number) ?? actualSummary);
    },
  };
});

function setup(
  next: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
    readonly summaries?: ReadonlyArray<PullRequestSummary>;
  } = {},
) {
  state.summaries.clear();
  state.thread =
    next.pullRequests === undefined
      ? null
      : makeThreadFixture({
          id: threadId,
          environmentId,
          projectId,
          linkedPullRequest: null,
          branchPullRequest: null,
          pullRequests: next.pullRequests,
        });
  for (const summary of next.summaries ?? []) state.summaries.set(summary.number, summary);
}

function makeLink(
  number: number,
  snapshot: ThreadPullRequestLink["snapshot"],
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "acme/repo",
    number,
    url: `https://github.com/acme/repo/pull/${number}`,
    source: "manual",
    linkedAt: "2026-12-03T00:00:00Z",
    stack: null,
    snapshot,
  };
}

function makeSummary(
  number: number,
  overrides: Partial<PullRequestSummary> & Pick<PullRequestSummary, "title" | "headBranch">,
): PullRequestSummary {
  return {
    provider: github,
    projectId,
    repository: "acme/repo",
    number,
    url: `https://github.com/acme/repo/pull/${number}`,
    state: "open",
    baseBranch: "main",
    updatedAt: "2026-12-04T05:00:00Z",
    ...overrides,
  };
}

function dragPayloadOf(anchor: Element): Record<string, unknown> | null {
  const stored = new Map<string, string>();
  const event = new Event("dragstart", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: { setData: (type: string, data: string) => stored.set(type, data) },
  });
  anchor.dispatchEvent(event);
  const raw = stored.get(COMPOSER_PULL_REQUEST_DRAG_TYPE);
  return raw === undefined ? null : (JSON.parse(raw) as Record<string, unknown>);
}

it("updates palette PR status from linked snapshots without a legacy link or branch PR", async () => {
  setup();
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

it("linked pull request rows reconcile shared summaries, null snapshots, partial fields, and explicit clears", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-04T06:00:00Z"));
  const staleLink = makeLink(42, {
    state: "open",
    title: "Old PR title",
    headBranch: "feat-old",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-12-03T12:00:00Z",
    syncedAt: "2026-12-03T12:00:00Z",
    author: actor("alice"),
    additions: 1,
    deletions: 2,
    checksState: "pending",
    reviewDecision: "review-required",
    mergeability: "mergeable",
  });
  const unsyncedLink = makeLink(99, null);
  const partialLink = makeLink(51, {
    state: "open",
    title: "Partial summary PR",
    headBranch: "feat-partial",
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: "2026-12-03T12:00:00Z",
    author: actor("erin"),
    additions: 8,
    deletions: 4,
    checksState: "failing",
    reviewDecision: "changes-requested",
  });
  const clearedLink = makeLink(52, {
    state: "open",
    title: "Cleared fields PR",
    headBranch: "feat-clear",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-12-03T12:00:00Z",
    syncedAt: "2026-12-03T12:00:00Z",
    author: actor("dave"),
    additions: 15,
    deletions: 6,
    checksState: "pending",
    reviewDecision: "review-required",
  });
  setup({
    pullRequests: [staleLink, unsyncedLink, partialLink, clearedLink],
    summaries: [
      makeSummary(42, {
        title: "Renamed PR title",
        headBranch: "feat-new",
        baseBranch: "release",
        isDraft: false,
        author: actor("bob"),
        additions: 100,
        deletions: 50,
        checksState: "passing",
        reviewDecision: "approved",
        mergeability: "conflicting",
      }),
      makeSummary(99, {
        title: "Live summary title",
        headBranch: "fix-99",
        isDraft: true,
        updatedAt: "2026-12-04T05:30:00Z",
        author: actor("carol"),
        additions: 12,
        deletions: 3,
        checksState: "failing",
        reviewDecision: "changes-requested",
      }),
      makeSummary(51, {
        title: "Partial summary updated",
        headBranch: "feat-partial",
        updatedAt: UNDATED_PULL_REQUEST_UPDATED_AT,
      }),
      makeSummary(52, {
        title: "Cleared fields updated",
        headBranch: "feat-clear",
        author: null,
        additions: 0,
        deletions: 0,
        checksState: null,
        reviewDecision: null,
      }),
    ],
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <div style={{ height: 400, width: 480 }}>
        <ThreadPullRequestsPanel threadRef={{ environmentId, threadId }} />
      </div>
    </AppAtomRegistryProvider>,
  );

  // Stale snapshot (#42) updates every displayed field and drag payload from summary.
  await expect.element(screen.getByText("Renamed PR title")).toBeVisible();
  expect(screen.getByText("Old PR title").query()).toBeNull();
  await expect.element(screen.getByText("feat-new")).toBeVisible();
  await expect.element(screen.getByText("release")).toBeVisible();
  await expect.element(screen.getByText("bob")).toBeVisible();
  expect(screen.getByText("alice").query()).toBeNull();
  await expect.element(screen.getByText("+100")).toBeVisible();
  await expect.element(screen.getByText("-50")).toBeVisible();
  await expect.element(screen.getByLabelText("All checks have passed")).toBeVisible();
  await expect.element(screen.getByText("Approved")).toBeInTheDocument();
  const row42 = screen.getByRole("link", { name: /#42/ }).element();
  expect(row42.textContent).toContain("1h ago");
  expect(row42.textContent).not.toContain("18h ago");
  expect(dragPayloadOf(row42)).toEqual({
    number: 42,
    title: "Renamed PR title",
    url: staleLink.url,
    headBranch: "feat-new",
    baseBranch: "release",
    state: "open",
    isDraft: false,
  });

  // Null snapshot (#99) populates full row and enables drag from live summary.
  await expect.element(screen.getByText("Live summary title")).toBeVisible();
  await expect.element(screen.getByText("fix-99")).toBeVisible();
  await expect.element(screen.getByText("carol")).toBeVisible();
  await expect.element(screen.getByText("+12")).toBeVisible();
  await expect.element(screen.getByText("-3")).toBeVisible();
  await expect.element(screen.getByText("30m ago")).toBeVisible();
  expect(screen.getByText("github.com/acme/repo").query()).toBeNull();
  expect(dragPayloadOf(screen.getByRole("link", { name: /#99/ }).element())).toEqual({
    number: 99,
    title: "Live summary title",
    url: unsyncedLink.url,
    headBranch: "fix-99",
    baseBranch: "main",
    state: "open",
    isDraft: true,
  });

  // Partial summary (#51) keeps snapshot author, diff stats, checks, review, and undated state.
  await expect.element(screen.getByText("Partial summary updated")).toBeVisible();
  await expect.element(screen.getByText("erin")).toBeVisible();
  await expect.element(screen.getByText("+8")).toBeVisible();
  await expect.element(screen.getByText("-4")).toBeVisible();
  const row51Text = screen.getByRole("link", { name: /#51/ }).element().textContent ?? "";
  expect(row51Text).toContain("Changes requested");
  expect(row51Text).not.toMatch(/ago|just now/i);
  expect(screen.getByText(/\d+d ago/).query()).toBeNull();

  // Explicit null/0 values in summary (#52) clear stale snapshot fields.
  await expect.element(screen.getByText("Cleared fields updated")).toBeVisible();
  expect(screen.getByText("dave").query()).toBeNull();
  expect(screen.getByText("+15").query()).toBeNull();
  expect(screen.getByText("-6").query()).toBeNull();
  expect(screen.getByLabelText("Some checks haven't completed yet").query()).toBeNull();
  expect(screen.getByText("Awaiting review").query()).toBeNull();
});
