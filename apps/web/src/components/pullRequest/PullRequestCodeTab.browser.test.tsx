import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestDetailView,
  type PullRequestDiffResult,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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
    return Atom.family((cursor: string) =>
      Atom.make<AsyncResult.AsyncResult<PullRequestDiffResult>>(
        AsyncResult.success(pages[cursor]!),
      ),
    );
  });
  return {
    // An environment query whose refetch returns equal content hands back the previous value
    // itself, so a refresh publishes a new result around the very same page.
    latePage: { patch: filePatch("late.test.ts"), truncated: false, nextCursor: null },
    pendingLatePage: Atom.make<AsyncResult.AsyncResult<PullRequestDiffResult>>(
      AsyncResult.initial(true),
    ),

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
          filePatch("early-0.ts") +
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
  latePage,
  pendingLatePage,
  whitespaceOnlyDiffAtom,
  onlyTestFilesDiffAtom,
  leadingSpaceDiffAtom,
  testFileDiffAtom,
  pagedDiffAtom,
} = diffAtoms;

const mocks = vi.hoisted(() => ({
  paged: false,
  shortPages: false,
  deferNextPage: false,
  holdNextPage: false,
  withTestFile: false,
  onlyTestFiles: false,
  whitespaceOnly: false,
  withLeadingSpaceFile: false,
  refreshed: false,
  viewer: "alice",
  diffCommits: [] as Array<string | undefined>,
  viewedPaths: null as ReadonlySet<string> | null,
  viewedListeners: new Set<() => void>(),
}));

function deliverViewedPaths(paths: ReadonlySet<string> | null) {
  mocks.viewedPaths = paths;
  for (const listener of mocks.viewedListeners) listener();
}

vi.mock(import("./usePullRequestReviewKey"), async () => {
  const { pullRequestReviewKey } = await import("./pullRequestReviewStore");
  const key = (
    environmentId: EnvironmentId,
    reference: { projectId: ProjectId; repository: string; number: number },
  ) => pullRequestReviewKey(reference, { environmentId, viewer: mocks.viewer });
  return {
    usePullRequestReviewKey: key,
    usePullRequestReviewScope: (
      environmentId: EnvironmentId,
      reference: { projectId: ProjectId; repository: string; number: number },
    ) => ({ key: key(environmentId, reference), ready: true }),
  };
});

vi.mock(import("~/lib/observeIntersection"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    observeIntersection: (...args: Parameters<typeof actual.observeIntersection>) =>
      mocks.holdNextPage ? () => {} : actual.observeIntersection(...args),
  };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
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
        ready: true,
        filePaths: viewedPaths === null ? null : [...viewedPaths],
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
      diff: (({ input }: { input: { cursor?: string; commit?: string } }) => {
        mocks.diffCommits.push(input.commit);
        if (mocks.deferNextPage && input.cursor === "page-2") return pendingLatePage;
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
  mocks.deferNextPage = false;
  mocks.holdNextPage = false;
  mocks.withTestFile = false;
  mocks.onlyTestFiles = false;
  mocks.whitespaceOnly = false;
  mocks.withLeadingSpaceFile = false;
  mocks.refreshed = false;
  mocks.viewer = "alice";
  mocks.diffCommits = [];
  mocks.viewedPaths = null;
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
it("keeps an unfinished inline comment when a background refresh changes another file", async () => {
  const { environmentId } = setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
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
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(reviewTab(0), { container });
  const contextLine = screen.getByText("three()", { exact: true }).first();
  await expect.element(contextLine).toBeVisible();
  const root = contextLine.element().getRootNode() as ShadowRoot;
  await userEvent.click(
    page.elementLocator(root.querySelector<HTMLElement>('[data-column-number="4"]')!),
  );
  const input = () => screen.getByRole("textbox", { name: /Comment on lines early-0\.ts/ });
  await input().fill("Unsent review note");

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
  await screen.getByRole("button", { name: "Comment actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit comment", exact: true }).click();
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

it.each([false, true])(
  "pages forward to a file asked for that is not loaded yet, then scrolls to it (grouped: %s)",
  async (groupByType) => {
    const { tab } = setup({ paged: true });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      diffFilesCollapsed: true,
      pullRequestViewing: { ...DEFAULT_CLIENT_SETTINGS.pullRequestViewing, groupByType },
    });
    using _preferences = {
      [Symbol.dispose]() {
        window.localStorage.removeItem("t3code.diffHideTestFiles");
        __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      },
    };
    const container = pagedContainer();
    await using screen = await render(tab(0), { container });
    await expect.element(screen.getByText("early-0.ts", { exact: true }).first()).toBeVisible();
    await screen.getByRole("button", { name: "Hide test files" }).click();

    const url = `${detail.url}/files#diff-${bytesToHex(sha256(new TextEncoder().encode("late.test.ts")))}R4-R5`;
    const settled = vi.fn();
    await screen.rerender(tab(0, null, url, settled));

    await expectFileHeaderShown(screen, container, "late.test.ts");
    await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
    // A settled link keeps its test file past the filter, and a later click reveals it again.
    await screen.rerender(tab(0, { path: "early-0.ts", nonce: 1 }));
    await expectFileHeaderShown(screen, container, "early-0.ts");
    await screen.rerender(tab(0, { path: "early-0.ts", nonce: 1 }, url, settled));
    await expectFileHeaderShown(screen, container, "late.test.ts");
  },
);

it.each(["kept..newer"])(
  "validates the selected commit scope %s against the pull request",
  async (selection) => {
    setup({ paged: false });
    const container = document.createElement("div");
    container.className = "flex h-[700px] w-[900px]";
    // The timeline can open a commit that a force-push removed from the pull request.
    await using screen = await render(
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        detail={{
          ...detail,
          commits: [
            {
              oid: "kept",
              messageHeadline: "Kept commit",
              committedDate: "2026-09-01T00:00:00Z",
            },
            {
              oid: "newer",
              messageHeadline: "Newer commit",
              committedDate: "2026-09-02T00:00:00Z",
            },
          ],
        }}
        selectedCommitOid={selection}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
      />,
      { container },
    );

    await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
    await expect
      .element(
        screen.getByRole("button", {
          name: selection === "gone" ? "Diff scope: All commits" : "Diff scope: 2 commits",
        }),
      )
      .toBeVisible();
    expect(mocks.diffCommits).not.toContain("gone");
    if (selection !== "gone") expect(mocks.diffCommits).toContain(selection);
  },
);

it("waits for a pending diff page before answering a conversation reveal", async () => {
  setup({ paged: true });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  mocks.deferNextPage = true;
  using _pendingPage = { [Symbol.dispose]: registry.mount(pendingLatePage) };
  const container = pagedContainer();
  const ui = (reveal: boolean) => (
    <RegistryContext.Provider value={registry}>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        detail={{
          ...detail,
          reviewThreads: [
            {
              id: "late-thread",
              path: "late.test.ts",
              line: 3,
              side: "right",
              isResolved: false,
              isOutdated: false,
              comments: [
                {
                  id: "late-comment",
                  author: { login: "reviewer", name: null, avatarUrl: null },
                  body: "Conversation on a later page",
                  createdAt: "2026-09-01T00:00:00Z",
                  url: null,
                },
              ],
            },
          ],
        }}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        revealRequest={
          reveal ? { path: "late.test.ts", threadId: "late-thread", line: 3, nonce: 1 } : null
        }
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(ui(false), { container });
  await expect.element(screen.getByText("early-0.ts", { exact: true }).first()).toBeVisible();
  await screen.rerender(ui(true));
  expect(registry.get(pendingLatePage).waiting).toBe(true);
  await expect
    .element(screen.getByRole("button", { name: /Conversations not on the diff loaded so far/ }))
    .toHaveAttribute("aria-expanded", "false");
  registry.set(pendingLatePage, AsyncResult.success(latePage));
  await expectFileHeaderShown(screen, container, "late.test.ts");
  await expect.element(screen.getByText("Conversation on a later page")).toBeVisible();
});

it("sends a selected line to an agent when the host cannot accept inline comments", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  const addToAgent = vi.fn();
  const container = pagedContainer();
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={detail}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      onAddToAgentSelection={addToAgent}
    />,
    { container },
  );
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  const root = screen.getByText("three()", { exact: true }).element().getRootNode() as ShadowRoot;
  const gutter = root.querySelector<HTMLElement>('[data-column-number="4"]')!;
  await userEvent.click(page.elementLocator(gutter));
  await expect
    .element(screen.getByRole("button", { name: "Add to agent", exact: true }))
    .toBeVisible();
  await screen.getByRole("textbox").fill("Explain this line");
  await screen.getByRole("button", { name: "Add to agent", exact: true }).click();
  expect(addToAgent).toHaveBeenCalledWith(
    expect.objectContaining({ request: "Explain this line" }),
  );
});

it("closes a mounted inline draft when its acting account changes", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  const container = pagedContainer();
  const ui = () => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        capabilities: {
          ...detail.capabilities,
          review: { ...detail.capabilities.review, inlineComment: true },
        },
        viewerPermissions: { ...detail.viewerPermissions, comment: true },
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      onAddToAgentSelection={() => {}}
    />
  );
  await using screen = await render(ui(), { container });
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
  const root = screen.getByText("three()", { exact: true }).element().getRootNode() as ShadowRoot;
  await userEvent.click(
    page.elementLocator(root.querySelector<HTMLElement>('[data-column-number="4"]')!),
  );
  await screen.getByRole("textbox").fill("Alice private inline feedback");
  mocks.viewer = "bob";
  await screen.rerender(ui());
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Add to review", exact: true }))
    .not.toBeInTheDocument();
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
