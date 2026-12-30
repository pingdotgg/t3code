import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetailView, PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { cloneElement } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

const diffAtoms = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const filePatch = (path: string, addition = "after()") =>
    [
      `diff --git a/${path} b/${path}`,
      "index 1111111..2222222 100644",
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,6 +1,6 @@",
      "-before()",
      `+${addition}`,
      " one()",
      " two()",
      " three()",
      " four()",
      " five()",
      "",
    ].join("\n");
  const firstPage: PullRequestDiffResult = {
    patch: filePatch("a.ts"),
    truncated: false,
    nextCursor: null,
  };
  const pagedDiffAtom = Atom.family((shortPages: boolean) => {
    const pages: Record<string, PullRequestDiffResult> = {
      first: {
        patch: Array.from({ length: shortPages ? 2 : 40 }, (_, index) =>
          filePatch(index === 1 ? "early-1.test.ts" : `early-${index}.ts`),
        ).join(""),
        truncated: true,
        nextCursor: "page-2",
      },
      "page-2": {
        patch: (shortPages ? filePatch("late.ts") : "") + filePatch("late.test.ts"),
        truncated: false,
        nextCursor: null,
      },
    };
    return Atom.family((cursor: string) => Atom.make(AsyncResult.success(pages[cursor]!)));
  });
  return {
    // An environment query whose refetch returns equal content hands back the previous value
    // itself, so a refresh publishes a new result around the very same page.
    diffAtom: Atom.make(() => AsyncResult.success(firstPage)),
    whitespaceOnlyDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: filePatch("a.ts", "  before()") }),
    ),
    onlyTestFilesDiffAtom: Atom.make(
      AsyncResult.success({ ...firstPage, patch: filePatch("a.test.ts") }),
    ),
    leadingSpaceDiffAtom: Atom.make(
      AsyncResult.success({
        ...firstPage,
        patch: [" note.txt", "note.txt"]
          .map((path) =>
            [
              `diff --git a/${path} b/${path}`,
              "new file mode 100644",
              "--- /dev/null",
              `+++ b/${path}`,
              "@@ -0,0 +1 @@",
              `+Added ${JSON.stringify(path)}`,
              "",
            ].join("\n"),
          )
          .join(""),
      }),
    ),
    testFileDiffAtom: Atom.make(() =>
      AsyncResult.success({
        patch:
          filePatch("early-0.ts").replace(" one()", "-one()\n+  one()") +
          filePatch("early-1.test.ts", "testOnly()") +
          filePatch("early-2.generated.ts") +
          (mocks.refreshed ? filePatch("early-3.ts") : ""),
        truncated: false,
        nextCursor: null,
      }),
    ),
    pagedDiffAtom,
  };
});
const {
  diffAtom,
  whitespaceOnlyDiffAtom,
  onlyTestFilesDiffAtom,
  leadingSpaceDiffAtom,
  testFileDiffAtom,
  pagedDiffAtom,
} = diffAtoms;

const mocks = vi.hoisted(() => ({
  paged: false,
  shortPages: false,
  holdNextPage: false,
  withTestFile: false,
  onlyTestFiles: false,
  whitespaceOnly: false,
  withLeadingSpaceFile: false,
  refreshed: false,
  diffCommits: [] as Array<string | undefined>,
  customDiff: null as
    | ((input: {
        readonly cursor?: string;
        readonly commit?: string;
        readonly cacheHeadSha?: string;
        readonly path?: string;
      }) => Atom.Atom<AsyncResult.AsyncResult<PullRequestDiffResult, unknown>>)
    | null,
  viewedPaths: null as ReadonlySet<string> | null,
  viewedListeners: new Set<() => void>(),
  conversationRenders: 0,
}));

function deliverViewedPaths(paths: ReadonlySet<string> | null) {
  mocks.viewedPaths = paths;
  for (const listener of mocks.viewedListeners) listener();
}

vi.mock(import("~/lib/observeIntersection"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    observeIntersection: (...args: Parameters<typeof actual.observeIntersection>) =>
      mocks.holdNextPage ? () => {} : actual.observeIntersection(...args),
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const command = vi.fn();
  return { ...(await original()), useAtomCommand: (() => command) as never };
});
vi.mock(import("~/components/RelativeTime"), () => ({
  RelativeTime: () => {
    mocks.conversationRenders += 1;
    return null;
  },
}));
vi.mock(import("./usePullRequestFilesViewed"), async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    mocks.viewedListeners.add(listener);
    return () => mocks.viewedListeners.delete(listener);
  };
  return {
    usePullRequestFilesViewed: () => {
      const viewedPaths = useSyncExternalStore(subscribe, () => mocks.viewedPaths);
      return {
        enabled: viewedPaths !== null,
        viewedCount: viewedPaths?.size ?? 0,
        isViewed: (path: string) => viewedPaths?.has(path) === true,
        isStale: () => false,
        setViewed: (path: string, viewed: boolean) => {
          const next = new Set(mocks.viewedPaths);
          if (viewed) next.add(path);
          else next.delete(path);
          deliverViewedPaths(next);
        },
        truncated: false,
        error: null,
        refresh: () => {},
      };
    },
  };
});
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      diff: (({
        input,
      }: {
        input: { cursor?: string; commit?: string; cacheHeadSha?: string; path?: string };
      }) => {
        mocks.diffCommits.push(input.commit);
        if (mocks.customDiff) return mocks.customDiff(input);
        if (mocks.paged) return pagedDiffAtom(mocks.shortPages)(input.cursor ?? "first");
        if (mocks.onlyTestFiles) return onlyTestFilesDiffAtom;
        if (mocks.whitespaceOnly) return whitespaceOnlyDiffAtom;
        if (mocks.withLeadingSpaceFile) return leadingSpaceDiffAtom;
        return mocks.withTestFile ? testFileDiffAtom : diffAtom;
      }) as never,
    },
  };
});
import { render } from "../../../test/render";
import PullRequestCodeTab from "./PullRequestCodeTab";

const detail: PullRequestDetailView = {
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
  deletions: 1,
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
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: false,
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

function setup({ paged }: { paged: boolean }) {
  window.localStorage.removeItem("t3code.diffHideTestFiles");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  mocks.paged = paged;
  mocks.shortPages = false;
  mocks.holdNextPage = false;
  mocks.withTestFile = false;
  mocks.onlyTestFiles = false;
  mocks.whitespaceOnly = false;
  mocks.withLeadingSpaceFile = false;
  mocks.refreshed = false;
  mocks.diffCommits = [];
  mocks.customDiff = null;
  mocks.viewedPaths = null;
  mocks.conversationRenders = 0;
  mocks.viewedListeners.clear();
  // The tab remembers folds and scroll per pull request for the session; each test starts fresh.
  const environmentId = EnvironmentId.make(expect.getState().currentTestName ?? "environment");
  return { environmentId, tab: tabIn(environmentId) };
}

const tabIn =
  (environmentId: EnvironmentId) =>
  (
    refreshToken: number,
    revealRequest: { readonly path: string; readonly nonce: number } | null = null,
    revealUrl?: string,
    onRevealSettled?: (url: string) => void,
    reviewThreads?: PullRequestDetailView["reviewThreads"],
  ) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={detail}
      detail={{
        ...detail,
        changedFiles: mocks.paged
          ? mocks.shortPages
            ? 4
            : 41
          : mocks.withLeadingSpaceFile
            ? 2
            : 1,
        capabilities: { ...detail.capabilities, viewedFiles: "host" },
        ...(reviewThreads ? { reviewThreads } : {}),
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      refreshToken={refreshToken}
      revealRequest={revealRequest}
      revealUrl={revealUrl}
      onRevealSettled={onRevealSettled}
    />
  );

it("keeps the diff after a refresh that brings back the same page", async () => {
  const { tab } = setup({ paged: false });
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();

  await screen.rerender(tab(1));

  await expect
    .element(screen.getByText("This pull request has no file changes."))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
});

it("restores saved Viewed folds, follows cleared marks, and allows explicit expansion", async () => {
  const { tab } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  mocks.viewedPaths = new Set(["a.ts"]);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");

  await screen.getByRole("button", { name: "Expand diff", exact: true }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  screen.getByRole("checkbox", { name: "Viewed" }).element().focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  screen.getByRole("checkbox", { name: "Viewed" }).element().focus();
  await userEvent.keyboard(" ");
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");

  deliverViewedPaths(new Set());
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).not.toBeChecked();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  deliverViewedPaths(new Set(["a.ts"]));
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
  await screen.getByRole("button", { name: "Expand all files", exact: true }).click();
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  // A remount, as after a thread switch, keeps the folds the reader left.
  await screen.rerender(<div />);
  await screen.rerender(tab(1));
  await expect
    .element(screen.getByRole("button", { name: "Collapse diff", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

it("leaves another file's conversation alone during a review and still marks Shift ranges", async () => {
  const { tab } = setup({ paged: true });
  mocks.shortPages = true;
  mocks.viewedPaths = new Set();
  const container = document.createElement("div");
  container.className = "flex h-[1000px] w-[900px]";
  const reviewThreads = [
    {
      id: "thread",
      path: "early-0.ts",
      line: 3,
      side: "right" as const,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "c1",
          author: { login: "r", name: null, avatarUrl: null },
          body: "Hi",
          createdAt: "2026-09-01T00:00:00Z",
          url: null,
        },
      ],
    },
  ];
  await using screen = await render(tab(0, null, undefined, undefined, reviewThreads), {
    container,
  });
  const checkboxes = screen.getByRole("checkbox", { name: "Viewed" });
  const expand = screen.getByRole("button", { name: "Expand diff", exact: true });
  const lines = screen.getByText("three()", { exact: true });
  await expect.element(checkboxes.nth(3)).toBeInTheDocument();
  await expand.first().click();
  await expect.element(screen.getByRole("button", { name: "Open · 1 comment" })).toBeVisible();
  // The checkbox is slotted into a shadow root, where Playwright's hit test rejects pointer clicks.
  const click = (index: number, shiftKey = false) =>
    checkboxes
      .nth(index)
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey }));

  mocks.conversationRenders = 0;
  // The first file is open, so this opens the second.
  await expand.first().click();
  await expect.element(lines.nth(1)).toBeVisible();
  click(1);
  await expect.element(checkboxes.nth(1)).toBeChecked();
  await expect.element(lines.nth(1)).not.toBeInTheDocument();
  expect(mocks.conversationRenders).toBe(0);

  click(3, true);
  await expect.element(checkboxes.nth(2)).toBeChecked();
  await expect.element(checkboxes.nth(3)).toBeChecked();
  await expect.element(checkboxes.nth(0)).not.toBeChecked();
});

function pagedContainer() {
  const container = document.createElement("div");
  container.className = "flex h-[500px] w-[900px]";
  return container;
}

async function expectFileHeaderShown(
  screen: Awaited<ReturnType<typeof render>>,
  container: HTMLElement,
  path: string,
) {
  const header = screen.getByText(path, { exact: true }).first();
  await expect.element(header).toBeInTheDocument();
  await vi.waitFor(() => {
    const bounds = container.querySelector(".diff-render-surface")!.getBoundingClientRect();
    const { top, bottom } = header.element().getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(bounds.top);
    expect(bottom).toBeLessThanOrEqual(bounds.bottom);
  });
}

it("scrolls to a file asked for as the tab opens", async () => {
  const { tab } = setup({ paged: true });
  const container = pagedContainer();
  await using screen = await render(tab(0, { path: "early-39.ts", nonce: 1 }), { container });

  await expectFileHeaderShown(screen, container, "early-39.ts");
});

// regression: #42199 an agent's push re-keyed every file and dropped the comment being typed
it("keeps an inline draft across whitespace toggles and background refreshes", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffFilesCollapsed: false,
    diffIgnoreWhitespace: false,
  });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable = {
    ...detail,
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, inlineComment: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex flex-col h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  const header = screen.getByText("early-0.ts", { exact: true }).first();
  await expect.element(header).toBeVisible();
  const root = header.element().getRootNode() as ShadowRoot;
  const addedLine = root.querySelector<HTMLElement>(
    '[data-column-number="1"][data-line-type="change-addition"]',
  );
  await userEvent.click(addedLine!);
  const input = () => screen.getByRole("textbox", { name: "Comment on lines early-0.ts:1" });
  await input().fill("Unsent review note");

  for (const name of ["Hide whitespace changes", "Show whitespace changes"]) {
    await screen.getByRole("button", { name }).click();
    await expect.element(input()).toHaveValue("Unsent review note");
  }

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent review note");
});

// An agent's push re-keys every file, which remounts the conversations drawn on their lines.
it("keeps an unsent reply to a review conversation when a background refresh changes the diff", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread-1",
        path: "early-0.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Please rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      review: { ...detail.capabilities.review, reply: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await input().fill("Unsent reply");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsent reply");

  // A reply the user cancelled stays closed through the next refresh.
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  mocks.refreshed = false;
  await screen.rerender(reviewTab(2));
  await expect.element(screen.getByText("3 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
  await expect.element(input()).not.toBeInTheDocument();
});

it("keeps an unsaved edit to a review comment when a background refresh changes the diff", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const reviewable: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread-1",
        path: "early-0.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Please rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
            canEdit: true,
          },
        ],
      },
    ],
    capabilities: {
      ...detail.capabilities,
      edit: { changeRequest: false, comment: true },
    },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const reviewTab = (backgroundRefreshToken: number) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={reviewable}
      detail={reviewable}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      backgroundRefreshToken={backgroundRefreshToken}
    />
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Edit comment" });
  await input().fill("Please rename this to total.");

  mocks.refreshed = true;
  await screen.rerender(reviewTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Please rename this to total.");
});

it("keeps an expanded file expanded when remounted, as after a thread switch", async () => {
  const { tab } = setup({ paged: false });
  {
    const container = document.createElement("div");
    container.className = "flex h-[700px] w-[900px]";
    await using screen = await render(tab(0), { container });
    const expand = screen.getByRole("button", { name: "Expand diff", exact: true });
    await expect.element(expand).toHaveAttribute("aria-expanded", "false");
    await expand.click();
    await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  }

  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Collapse diff", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

it("comes back at the diff scroll position it left when remounted", async () => {
  const { tab } = setup({ paged: true });
  const surface = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  {
    await using screen = await render(tab(0), { container: pagedContainer() });
    await expect.element(screen.getByText("early-0.ts", { exact: true })).toBeVisible();
    surface().scrollTop = 600;
    surface().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(surface().scrollTop).toBe(600));
  }

  await using screen = await render(tab(0), { container: pagedContainer() });
  await expect.element(screen.getByText(/\.ts$/).first()).toBeInTheDocument();
  await vi.waitFor(() => expect(surface().scrollTop).toBe(600));
});

it("comes back at each commit's own scroll position when switching between loaded commits", async () => {
  const { tab } = setup({ paged: true });
  const surface = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  const element = tab(0);
  const at = (selectedCommitOid: string | null) =>
    cloneElement(element, {
      selectedCommitOid,
      detail: {
        ...element.props.detail,
        commits: [
          { oid: "abc1234", messageHeadline: "One commit", committedDate: "2026-09-01T00:00:00Z" },
        ],
      },
    });
  const scrollTo = async (scrollTop: number) => {
    surface().scrollTop = scrollTop;
    surface().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(surface().scrollTop).toBe(scrollTop));
  };
  await using screen = await render(at(null), { container: pagedContainer() });
  await expect.element(screen.getByText("early-0.ts", { exact: true })).toBeVisible();
  await scrollTo(600);

  await screen.rerender(at("abc1234"));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: One commit" }))
    .toBeVisible();
  await scrollTo(300);

  await screen.rerender(at(null));
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  await vi.waitFor(() => expect(surface().scrollTop).toBe(600));

  await screen.rerender(at("abc1234"));
  await vi.waitFor(() => expect(surface().scrollTop).toBe(300));
});

it("refreshes inline review pagination when comment count or cursor changes", async () => {
  const { tab } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const thread = (commentCount: number, nextCommentsCursor?: string) => [
    {
      id: "thread",
      path: "a.ts",
      line: 3,
      side: "right" as const,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "c1",
          author: { login: "r", name: null, avatarUrl: null },
          body: "Hi",
          createdAt: "2026-09-01T00:00:00Z",
          url: null,
        },
      ],
      commentCount,
      ...(nextCommentsCursor ? { nextCommentsCursor } : {}),
    },
  ];
  await using screen = await render(tab(0, null, undefined, undefined, thread(1)), { container });
  await expect.element(screen.getByRole("button", { name: "Open · 1 comment" })).toBeVisible();
  await screen.rerender(tab(0, null, undefined, undefined, thread(2)));
  await expect.element(screen.getByRole("button", { name: "Open · 2 comments" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Load more comments", exact: true }))
    .not.toBeInTheDocument();
  await screen.rerender(tab(0, null, undefined, undefined, thread(2, "page-2")));
  await expect
    .element(screen.getByRole("button", { name: "Load more comments", exact: true }))
    .toBeVisible();
});

it("places the plus right after the file count while more diff pages remain", async () => {
  const { environmentId } = setup({ paged: true });
  mocks.shortPages = true;
  mocks.holdNextPage = true;
  deliverViewedPaths(new Set(["late.ts"]));
  const partialDetail: PullRequestDetailView = {
    ...detail,
    changedFiles: 0,
    capabilities: { ...detail.capabilities, viewedFiles: "environment" },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      reference={partialDetail}
      detail={partialDetail}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />,
    { container },
  );

  await expect.element(screen.getByText("2+ files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("0+ / 2+", { exact: true })).toBeVisible();
});

function makePagedDiffHarness() {
  const filePatch = (path: string, addition: string) =>
    [
      `diff --git a/${path} b/${path}`,
      "index 1111111..2222222 100644",
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,2 +1,2 @@",
      "-before()",
      `+${addition}`,
      " keep()",
      "",
    ].join("\n");
  const requests: Array<{
    readonly cursor: string | null;
    readonly cacheHeadSha: string | undefined;
    readonly path: string | undefined;
    readonly resolve: (value: PullRequestDiffResult) => void;
  }> = [];
  const atoms = new Map<
    string,
    Atom.Atom<AsyncResult.AsyncResult<PullRequestDiffResult, unknown>>
  >();
  mocks.customDiff = (input) => {
    const cursor = input.cursor ?? null;
    const cacheHeadSha = input.cacheHeadSha;
    const path = input.path;
    const key = JSON.stringify([cursor, input.commit ?? null, cacheHeadSha ?? null, path ?? null]);
    let atom = atoms.get(key);
    if (atom === undefined) {
      atom = Atom.make(() =>
        Effect.callback<PullRequestDiffResult>((resume) => {
          requests.push({
            cursor,
            cacheHeadSha,
            path,
            resolve: (value) => resume(Effect.succeed(value)),
          });
        }),
      ).pipe(Atom.keepAlive);
      atoms.set(key, atom);
    }
    return atom;
  };
  return { filePatch, requests, atoms };
}

it("refreshes page 2+ on background refresh even when page 1 is unchanged", async () => {
  const { environmentId } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const { filePatch, requests } = makePagedDiffHarness();
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());

  const page1: PullRequestDiffResult = {
    patch: filePatch("page1.ts", "page1Before()"),
    truncated: true,
    nextCursor: "2",
  };
  const page2Before: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "page2Before()"),
    truncated: false,
    nextCursor: null,
  };
  const page2After: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "page2AfterPush()"),
    truncated: false,
    nextCursor: null,
  };

  const renderTab = (props: {
    refreshToken?: number;
    backgroundRefreshToken?: number;
    headSha?: string;
  }) => (
    <RegistryContext.Provider value={registry}>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={environmentId}
        reference={detail}
        detail={{
          ...detail,
          changedFiles: 2,
          ...(props.headSha === undefined ? {} : { headSha: props.headSha }),
        }}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        refreshToken={props.refreshToken ?? 0}
        backgroundRefreshToken={props.backgroundRefreshToken ?? 0}
      />
    </RegistryContext.Provider>
  );

  const container = document.createElement("div");
  container.className = "flex h-[900px] w-[900px]";
  await using screen = await render(renderTab({ headSha: "sha-1" }), { container });

  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.cursor).toBeNull();
  expect(requests[0]?.cacheHeadSha).toBe("sha-1");
  requests[0]!.resolve(page1);

  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]?.cursor).toBe("2");
  expect(requests[1]?.cacheHeadSha).toBe("sha-1");
  requests[1]!.resolve(page2Before);

  await expect.element(screen.getByText("page2Before()", { exact: true })).toBeVisible();

  // Agent turn finishes and triggers background refresh before detail.headSha updates:
  // page 1 is unchanged, only page 2 changed.
  await screen.rerender(renderTab({ headSha: "sha-1", backgroundRefreshToken: 1 }));
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2]?.cursor).toBeNull();
  requests[2]!.resolve({ ...page1 });

  await vi.waitFor(() => expect(requests).toHaveLength(4));
  expect(requests[3]?.cursor).toBe("2");
  requests[3]!.resolve(page2After);

  await expect.element(screen.getByText("page2AfterPush()", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("page2Before()", { exact: true })).not.toBeInTheDocument();
});

it("refreshes cached page 2+ on manual refresh instead of reading stale cache", async () => {
  const { environmentId } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const { filePatch, requests } = makePagedDiffHarness();
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());

  const page1: PullRequestDiffResult = {
    patch: filePatch("page1.ts", "page1Stable()"),
    truncated: true,
    nextCursor: "2",
  };
  const page2Before: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "stalePage2()"),
    truncated: false,
    nextCursor: null,
  };
  const page2After: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "freshPage2()"),
    truncated: false,
    nextCursor: null,
  };

  const renderTab = (refreshToken: number, headSha = "sha-1") => (
    <RegistryContext.Provider value={registry}>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={environmentId}
        reference={detail}
        detail={{ ...detail, changedFiles: 2, headSha }}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        refreshToken={refreshToken}
      />
    </RegistryContext.Provider>
  );

  const container = document.createElement("div");
  container.className = "flex h-[900px] w-[900px]";
  await using screen = await render(renderTab(0), { container });

  await vi.waitFor(() => expect(requests).toHaveLength(1));
  requests[0]!.resolve(page1);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  requests[1]!.resolve(page2Before);
  await expect.element(screen.getByText("stalePage2()", { exact: true })).toBeVisible();

  // Manual refresh arrives before detail.headSha moves (or without headSha changing).
  await screen.rerender(renderTab(1));
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2]?.cursor).toBeNull();
  // Loaded slices stay mounted while revalidating instead of replacing the viewer with loading.
  await expect.element(screen.getByText("Loading pull request diff...")).not.toBeInTheDocument();
  requests[2]!.resolve(page1);

  // Page 2 must be refetched rather than kept from stale cache.
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  expect(requests[3]?.cursor).toBe("2");

  requests[3]!.resolve(page2After);
  await expect.element(screen.getByText("freshPage2()", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("stalePage2()", { exact: true })).not.toBeInTheDocument();
});

it("keys diff pages by detail.headSha and revalidates loaded pages when the head moves", async () => {
  const { environmentId } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const { filePatch, requests } = makePagedDiffHarness();
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());

  const page1: PullRequestDiffResult = {
    patch: filePatch("page1.ts", "page1Stable()"),
    truncated: true,
    nextCursor: "2",
  };
  const page2Sha1: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "fromSha1()"),
    truncated: false,
    nextCursor: null,
  };
  const page2Sha2: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "fromSha2()"),
    truncated: false,
    nextCursor: null,
  };

  const renderTab = (headSha: string) => (
    <RegistryContext.Provider value={registry}>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={environmentId}
        reference={detail}
        detail={{ ...detail, changedFiles: 2, headSha }}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
      />
    </RegistryContext.Provider>
  );

  const container = document.createElement("div");
  container.className = "flex h-[900px] w-[900px]";
  await using screen = await render(renderTab("sha-1"), { container });

  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]?.cacheHeadSha).toBe("sha-1");
  requests[0]!.resolve(page1);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]?.cacheHeadSha).toBe("sha-1");
  requests[1]!.resolve(page2Sha1);
  await expect.element(screen.getByText("fromSha1()", { exact: true })).toBeVisible();

  // Detail updates to a new headSha while mounted: revalidates page 1 -> page 2 under sha-2.
  await screen.rerender(renderTab("sha-2"));
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2]?.cursor).toBeNull();
  expect(requests[2]?.cacheHeadSha).toBe("sha-2");
  requests[2]!.resolve(page1);

  await vi.waitFor(() => expect(requests).toHaveLength(4));
  expect(requests[3]?.cursor).toBe("2");
  expect(requests[3]?.cacheHeadSha).toBe("sha-2");
  requests[3]!.resolve(page2Sha2);

  await expect.element(screen.getByText("fromSha2()", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("fromSha1()", { exact: true })).not.toBeInTheDocument();
});

it("restarts from page 1 instead of mixing revisions when page 2 changes on reconnect", async () => {
  const { environmentId } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const { filePatch, requests, atoms } = makePagedDiffHarness();
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());

  const page1Before: PullRequestDiffResult = {
    patch: filePatch("page1.ts", "page1BeforeReconnect()"),
    truncated: true,
    nextCursor: "2",
  };
  const page1After: PullRequestDiffResult = {
    patch: filePatch("page1.ts", "page1AfterReconnect()"),
    truncated: true,
    nextCursor: "2",
  };
  const page2Before: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "page2BeforeReconnect()"),
    truncated: false,
    nextCursor: null,
  };
  const page2After: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "page2AfterReconnect()"),
    truncated: false,
    nextCursor: null,
  };

  const container = document.createElement("div");
  container.className = "flex h-[900px] w-[900px]";
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={environmentId}
        reference={detail}
        detail={{ ...detail, changedFiles: 2, headSha: "sha-1" }}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
      />
    </RegistryContext.Provider>,
    { container },
  );

  await vi.waitFor(() => expect(requests).toHaveLength(1));
  requests[0]!.resolve(page1Before);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  requests[1]!.resolve(page2Before);
  await expect.element(screen.getByText("page2BeforeReconnect()", { exact: true })).toBeVisible();

  // Simulate a reconnect refreshing the currently mounted page 2 atom with a newer revision.
  const page2Atom = atoms.get(JSON.stringify(["2", null, "sha-1", null]))!;
  registry.refresh(page2Atom);
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2]?.cursor).toBe("2");
  requests[2]!.resolve(page2After);

  // Code tab must restart from page 1 and refresh it rather than pairing old page 1 with new page 2.
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  expect(requests[3]?.cursor).toBeNull();
  requests[3]!.resolve(page1After);

  await vi.waitFor(() => expect(requests).toHaveLength(5));
  expect(requests[4]?.cursor).toBe("2");
  requests[4]!.resolve(page2After);

  await expect.element(screen.getByText("page1AfterReconnect()", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("page2AfterReconnect()", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("page1BeforeReconnect()", { exact: true }))
    .not.toBeInTheDocument();
});

it("keeps an unsent inline comment on a withheld file when detail.headSha moves and the file is unchanged", async () => {
  const { environmentId } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const { filePatch, requests } = makePagedDiffHarness();
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());

  const placeholderPatch = [
    "diff --git a/big.ts b/big.ts",
    "index 1111111..2222222 100644",
    "--- a/big.ts",
    "+++ b/big.ts",
    "",
  ].join("\n");
  const pageWithWithheld = (otherAddition: string): PullRequestDiffResult => ({
    patch: `${filePatch("small.ts", otherAddition)}${placeholderPatch}`,
    truncated: true,
    nextCursor: null,
    withheldFilesReadable: true,
    omittedFileStats: [{ path: "big.ts", additions: 1, deletions: 1 }],
  });
  const bigPatchUnchanged: PullRequestDiffResult = {
    patch: filePatch("big.ts", "withheldLine()"),
    truncated: false,
    nextCursor: null,
  };
  const bigPatchChanged: PullRequestDiffResult = {
    patch: filePatch("big.ts", "withheldLineChanged()"),
    truncated: false,
    nextCursor: null,
  };

  const renderTab = (headSha: string) => (
    <RegistryContext.Provider value={registry}>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={environmentId}
        reference={detail}
        detail={{
          ...detail,
          changedFiles: 2,
          headSha,
          capabilities: {
            ...detail.capabilities,
            review: { ...detail.capabilities.review, inlineComment: true },
          },
          viewerPermissions: { ...detail.viewerPermissions, comment: true },
        }}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
      />
    </RegistryContext.Provider>
  );

  const container = document.createElement("div");
  container.className = "flex h-[900px] w-[900px]";
  await using screen = await render(renderTab("sha-1"), { container });

  await vi.waitFor(() => expect(requests).toHaveLength(1));
  requests[0]!.resolve(pageWithWithheld("smallSha1()"));

  await screen.getByRole("button", { name: "Load diff", exact: true }).click();
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]?.path).toBe("big.ts");
  expect(requests[1]?.cacheHeadSha).toBeUndefined();
  requests[1]!.resolve(bigPatchUnchanged);

  await expect.element(screen.getByText("withheldLine()", { exact: true })).toBeVisible();
  const bigHeader = screen.getByText("big.ts", { exact: true }).first();
  const root = bigHeader.element().getRootNode() as ShadowRoot;
  const addedLine = root.querySelector<HTMLElement>(
    '[data-column-number="1"][data-line-type="change-addition"]',
  );
  await userEvent.click(addedLine!);
  const input = () => screen.getByRole("textbox", { name: "Comment on lines big.ts:1" });
  await input().fill("Draft on withheld file");

  // Push moves headSha (changing another file); withheld file stays mounted while refetching
  // and keeps the draft when its refetched patch is unchanged.
  await screen.rerender(renderTab("sha-2"));
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  const sha2Page = requests.slice(2).find((req) => req.path === undefined);
  const bigRefresh = requests.slice(2).find((req) => req.path === "big.ts");
  expect(sha2Page?.cacheHeadSha).toBe("sha-2");
  expect(bigRefresh?.cacheHeadSha).toBeUndefined();
  await expect.element(input()).toHaveValue("Draft on withheld file");

  sha2Page!.resolve(pageWithWithheld("smallSha2()"));
  bigRefresh!.resolve({ ...bigPatchUnchanged });
  await expect.element(screen.getByText("smallSha2()", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Draft on withheld file");

  // When a later push actually changes the withheld file, the outdated draft is dropped.
  await screen.rerender(renderTab("sha-3"));
  await vi.waitFor(() => expect(requests).toHaveLength(6));
  const sha3Page = requests.slice(4).find((req) => req.path === undefined);
  const bigRefresh2 = requests.slice(4).find((req) => req.path === "big.ts");
  sha3Page!.resolve(pageWithWithheld("smallSha3()"));
  bigRefresh2!.resolve(bigPatchChanged);
  await expect.element(screen.getByText("withheldLineChanged()", { exact: true })).toBeVisible();
  await expect.element(input()).not.toBeInTheDocument();
});

it("keeps the diff and inline composer mounted when headSha and refreshToken update together", async () => {
  const { environmentId } = setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _prefs = { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
  const { filePatch, requests } = makePagedDiffHarness();
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (value) => value.dispose());

  const page1: PullRequestDiffResult = {
    patch: filePatch("page1.ts", "page1Stable()"),
    truncated: true,
    nextCursor: "2",
  };
  const page2Sha1: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "page2Sha1()"),
    truncated: false,
    nextCursor: null,
  };
  const page2Sha2: PullRequestDiffResult = {
    patch: filePatch("page2.ts", "page2Sha2()"),
    truncated: false,
    nextCursor: null,
  };

  const renderTab = (headSha: string, refreshToken: number) => (
    <RegistryContext.Provider value={registry}>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={environmentId}
        reference={detail}
        detail={{
          ...detail,
          changedFiles: 2,
          headSha,
          capabilities: {
            ...detail.capabilities,
            review: { ...detail.capabilities.review, inlineComment: true },
          },
          viewerPermissions: { ...detail.viewerPermissions, comment: true },
        }}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        refreshToken={refreshToken}
      />
    </RegistryContext.Provider>
  );

  const container = document.createElement("div");
  container.className = "flex h-[900px] w-[900px]";
  await using screen = await render(renderTab("sha-1", 0), { container });

  await vi.waitFor(() => expect(requests).toHaveLength(1));
  requests[0]!.resolve(page1);
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  requests[1]!.resolve(page2Sha1);
  await expect.element(screen.getByText("page2Sha1()", { exact: true })).toBeVisible();

  const header = screen.getByText("page1.ts", { exact: true }).first();
  const root = header.element().getRootNode() as ShadowRoot;
  const addedLine = root.querySelector<HTMLElement>(
    '[data-column-number="1"][data-line-type="change-addition"]',
  );
  await userEvent.click(addedLine!);
  const input = () => screen.getByRole("textbox", { name: "Comment on lines page1.ts:1" });
  await input().fill("Typing during push");

  // Push updates both headSha and updatedAt (bumping refreshToken) in the same render.
  await screen.rerender(renderTab("sha-2", 1));
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(requests[2]?.cursor).toBeNull();
  expect(requests[2]?.cacheHeadSha).toBe("sha-2");

  // The viewer and composer must stay mounted (no full-tab loading state) while sha-2 loads.
  await expect.element(screen.getByText("Loading pull request diff...")).not.toBeInTheDocument();
  await expect.element(input()).toHaveValue("Typing during push");
  expect(requests).toHaveLength(3);

  requests[2]!.resolve({ ...page1 });
  await vi.waitFor(() => expect(requests).toHaveLength(4));
  expect(requests[3]?.cursor).toBe("2");
  expect(requests[3]?.cacheHeadSha).toBe("sha-2");
  requests[3]!.resolve(page2Sha2);

  await expect.element(screen.getByText("page2Sha2()", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Typing during push");

  // Force-pushing back to the still-cached sha-1 with a bumped refreshToken must revalidate
  // page 2 after page 1 settles unchanged instead of dropping revalidatingCursors.
  await screen.rerender(renderTab("sha-1", 2));
  await vi.waitFor(() => expect(requests).toHaveLength(5));
  expect(requests[4]?.cursor).toBeNull();
  expect(requests[4]?.cacheHeadSha).toBe("sha-1");
  expect(requests).toHaveLength(5);

  requests[4]!.resolve({ ...page1 });
  await vi.waitFor(() => expect(requests).toHaveLength(6));
  expect(requests[5]?.cursor).toBe("2");
  expect(requests[5]?.cacheHeadSha).toBe("sha-1");
  requests[5]!.resolve(page2Sha1);

  await expect.element(screen.getByText("page2Sha1()", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Typing during push");
});
