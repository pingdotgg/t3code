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
import { RegistryProvider } from "@effect/atom-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { setAppearanceMode } from "../../hooks/useTheme";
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
  whitespaceOnlyDiffAtom,
  onlyTestFilesDiffAtom,
  testFileDiffAtom,
  pagedDiffAtom,
  latePage,
  pendingLatePage,
} = diffAtoms;

const mocks = vi.hoisted(() => ({
  paged: false,
  shortPages: false,
  deferNextPage: false,
  withTestFile: false,
  onlyTestFiles: false,
  whitespaceOnly: false,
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
        return mocks.withTestFile ? testFileDiffAtom : diffAtom;
      }) as never,
    },
  };
});

import { WorkerPoolManager } from "@pierre/diffs/worker";
import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";
import { act, render, stubGlobal } from "../../../test/render";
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
  mocks.withTestFile = false;
  mocks.onlyTestFiles = false;
  mocks.whitespaceOnly = false;
  mocks.refreshed = false;
  mocks.viewer = "alice";
  mocks.diffCommits = [];
  mocks.viewedPaths = null;
  mocks.viewedListeners.clear();
}

const tab = (
  refreshToken: number,
  revealRequest: { readonly path: string; readonly nonce: number } | null = null,
  revealUrl?: string,
  onRevealSettled?: (url: string) => void,
) => (
  <PullRequestCodeTab
    scrollerRef={() => {}}
    environmentId={EnvironmentId.make("environment")}
    reference={detail}
    detail={{
      ...detail,
      changedFiles: mocks.paged ? (mocks.shortPages ? 4 : 41) : 1,
      capabilities: { ...detail.capabilities, viewedFiles: "host" },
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
  setup({ paged: false });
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

it("can show test files again from the narrow Code tab empty state", async () => {
  setup({ paged: false });
  mocks.onlyTestFiles = true;
  const container = document.createElement("div");
  container.className = "h-[700px] w-[429px]";
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Hide test files", exact: true }).click();

  await expect.element(screen.getByText("1 test file hidden", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Show test files", exact: true }).click();
  await expect.element(screen.getByText("a.test.ts", { exact: true }).first()).toBeVisible();
});

it("restores saved Viewed folds, follows cleared marks, and allows explicit expansion", async () => {
  setup({ paged: false });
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

  await screen.rerender(<div />);
  await screen.rerender(tab(1));
  await expect
    .element(screen.getByRole("button", { name: "Expand diff", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
});

// regression: #13279 a Viewed answer that lands after a link reveals a file must not fold it
it("keeps a revealed file open when its Viewed mark loads afterwards", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  mocks.viewedPaths = new Set();
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0, { path: "a.ts", nonce: 1 }), { container });
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();

  deliverViewedPaths(new Set(["a.ts"]));
  await expect.element(screen.getByRole("checkbox", { name: "Viewed" })).toBeChecked();

  await expect
    .element(screen.getByRole("button", { name: "Collapse diff" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("three()", { exact: true })).toBeVisible();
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
  setup({ paged: true });
  const container = pagedContainer();
  await using screen = await render(tab(0, { path: "early-39.ts", nonce: 1 }), { container });

  await expectFileHeaderShown(screen, container, "early-39.ts");
});

it.each([false, true])(
  "pages forward to a file asked for that is not loaded yet, then scrolls to it (grouped: %s)",
  async (groupByType) => {
    setup({ paged: true });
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

it("keeps a linked test file expanded when a refresh changes the rest of the diff", async () => {
  setup({ paged: false });
  mocks.withTestFile = true;
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: true });
  using _preferences = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  await screen.getByRole("button", { name: "Hide test files" }).click();

  const path = "early-1.test.ts";
  const url = `${detail.url}/files#diff-${bytesToHex(sha256(new TextEncoder().encode(path)))}`;
  const settled = vi.fn();
  await screen.rerender(tab(0, null, url, settled));
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
  await screen.rerender(tab(0));
  const testLine = screen.getByText("testOnly()", { exact: true });
  await expect.element(testLine).toBeVisible();

  mocks.refreshed = true;
  await screen.rerender(tab(1));
  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(testLine).toBeVisible();
});

// regression: #42199 an agent's push re-keyed every file and dropped the comment being typed
it("keeps an unfinished inline comment when a background refresh changes another file", async () => {
  setup({ paged: false });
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
      environmentId={EnvironmentId.make("environment")}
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

// regression: a source file's fold was keyed by the whole patch's hash, so any refresh dropped it
it("keeps a source file expanded when a background refresh changes another file", async () => {
  setup({ paged: false });
  mocks.withTestFile = true;
  // Its own registry, so the refreshed patch an earlier test cached is not the starting diff.
  const backgroundTab = (backgroundRefreshToken: number) => (
    <RegistryProvider>
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        detail={detail}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
        backgroundRefreshToken={backgroundRefreshToken}
      />
    </RegistryProvider>
  );
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(backgroundTab(0), { container });
  await expect.element(screen.getByText("3 files", { exact: true })).toBeVisible();
  const diffToggle = async (path: string) => {
    const header = screen.getByText(path, { exact: true }).first();
    await expect.element(header).toBeVisible();
    const { host } = header.element().getRootNode() as ShadowRoot;
    return page.elementLocator(host).getByRole("button", { name: /^(Expand|Collapse) diff$/ });
  };
  const toggle = await diffToggle("early-0.ts");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");

  mocks.refreshed = true;
  await screen.rerender(backgroundTab(1));

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(await diffToggle("early-0.ts")).toHaveAttribute("aria-expanded", "true");
});

// Two short pages of a source and a test file each; the next page loads only through the file tree.
async function renderShortPages(stack: AsyncDisposableStack) {
  setup({ paged: true });
  mocks.shortPages = true;
  mocks.viewedPaths = new Set(["late.ts"]);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  stack.defer(() => {
    window.localStorage.removeItem("t3code.diffHideTestFiles");
    window.localStorage.removeItem("t3code.pullRequestFileTreeOpen");
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  });
  stack.use(
    stubGlobal(
      "IntersectionObserver",
      class extends IntersectionObserver {
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          super(options?.rootMargin === "240px" ? () => {} : callback, options);
        }
      },
    ),
  );
  const container = document.createElement("div");
  container.className = "h-[1000px] w-[900px]";
  const screen = stack.use(await render(tab(0), { container }));
  const loadNextPage = async () => {
    await screen.getByRole("button", { name: "Show file tree", exact: true }).click();
    const loadMore = screen.getByRole("button", { name: "Load more files", exact: true });
    await loadMore.click();
    await expect.element(loadMore).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Hide file tree", exact: true }).click();
  };
  // The later page sits at the bottom of the list, which grows as expanded files render.
  const diffToggle = async (path: string) => {
    const scroller = container.querySelector(".diff-render-surface")!;
    const header = await vi.waitFor(() => {
      scroller.scrollTop = scroller.scrollHeight;
      return screen.getByText(path, { exact: true }).element();
    });
    const { host } = header.getRootNode() as ShadowRoot;
    return page.elementLocator(host).getByRole("button", { name: /^(Expand|Collapse) diff$/ });
  };
  const filter = screen.getByRole("button", { name: "Hide test files" });
  return { screen, loadNextPage, diffToggle, filter };
}

it("keeps a later test file folded by hand through a refresh and bulk toggles while hidden", async () => {
  await using stack = new AsyncDisposableStack();
  const { screen, loadNextPage, diffToggle, filter } = await renderShortPages(stack);
  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1 / 4", { exact: true })).toBeVisible();
  await loadNextPage();
  await expect.element(screen.getByText("1 / 4", { exact: true })).toBeVisible();
  const lateTest = await diffToggle("late.test.ts");
  await lateTest.click();
  await expect.element(lateTest).toHaveAttribute("aria-expanded", "false");
  await filter.click();
  await expect.element(screen.getByText("1 / 2", { exact: true })).toBeVisible();

  // A refresh drops the loaded later page, so the bulk toggles below run without it.
  await screen.rerender(tab(1));
  await expect.element(screen.getByText("1 test file hidden", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Collapse all files", exact: true }).click();
  await screen.getByRole("button", { name: "Expand all files", exact: true }).click();
  await loadNextPage();
  await filter.click();

  await expect.element(screen.getByText("4 files", { exact: true })).toBeVisible();
  await expect.element(await diffToggle("late.test.ts")).toHaveAttribute("aria-expanded", "false");
});

it("never requests the diff of a selected commit the pull request no longer has", async () => {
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
        ],
      }}
      selectedCommitOid="gone"
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />,
    { container },
  );

  await expect.element(screen.getByText("1 file", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: All commits" }))
    .toBeVisible();
  expect(mocks.diffCommits).not.toContain("gone");
});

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
              oid: "newer",
              messageHeadline: "Newer commit",
              committedDate: "2026-09-02T00:00:00Z",
            },
            {
              oid: "kept",
              messageHeadline: "Kept commit",
              committedDate: "2026-09-01T00:00:00Z",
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
it("answers a commit's diff link only once that commit's diff is shown", async () => {
  setup({ paged: true });
  mocks.viewedPaths = new Set(["early-0.ts", "late.test.ts"]);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const oid = "c".repeat(40);
  const withCommit = {
    ...detail,
    changedFiles: 70,
    capabilities: { ...detail.capabilities, viewedFiles: "host" as const },
    commits: [
      {
        oid,
        messageHeadline: "Linked commit",
        committedDate: "2026-09-01T00:00:00Z",
        changedFiles: 41,
      },
    ],
  };
  const url = `${detail.url}/commits/${oid}#diff-${bytesToHex(sha256(new TextEncoder().encode("early-0.ts")))}R2`;
  const settled = vi.fn();
  const scoped = (selectedCommitOid: string | null, revealUrl?: string) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={withCommit}
      selectedCommitOid={selectedCommitOid}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
      revealUrl={revealUrl}
      onRevealSettled={settled}
    />
  );
  await using screen = await render(scoped(null), { container });
  await expect.element(screen.getByText("70 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("2 / 70", { exact: true })).toBeVisible();

  // The panel selects the link's commit after this tab has already seen the link.
  await screen.rerender(scoped(null, url));
  expect(settled).not.toHaveBeenCalled();
  await screen.rerender(scoped(oid, url));
  await expect.element(screen.getByText("41 files", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1+ / 41", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
});

it("hides a resolved conversation behind avatars on its line until they are clicked", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  const comment = {
    author: { login: "reviewer", name: null, avatarUrl: null },
    body: "Rename this.",
    createdAt: "2026-09-01T00:00:00Z",
    url: null,
  };
  const withThread = (isResolved: boolean, oldSideToo = false, revealed = false) => (
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      revealRequest={revealed ? { path: "a.ts", threadId: "thread", nonce: 1 } : null}
      detail={{
        ...detail,
        capabilities: {
          ...detail.capabilities,
          review: { ...detail.capabilities.review, reply: true },
        },
        viewerPermissions: { ...detail.viewerPermissions, comment: true },
        reviewThreads: [
          {
            id: "thread",
            path: "a.ts",
            line: 3,
            side: "right",
            isResolved,
            isOutdated: false,
            comments: [{ id: "comment", ...comment }],
          },
          ...(oldSideToo
            ? [
                {
                  id: "old-side",
                  path: "a.ts",
                  line: 3,
                  side: "left" as const,
                  isResolved: true,
                  isOutdated: false,
                  comments: [{ id: "old-side-comment", ...comment }],
                },
              ]
            : []),
        ],
      }}
      selectedCommitOid={null}
      onSelectedCommitChange={() => {}}
      onRefresh={() => {}}
    />
  );
  await using screen = await render(withThread(true), { container });
  const marker = screen.getByRole("button", { name: "Resolved conversation", exact: true });
  const card = (state: string) => screen.getByRole("button", { name: `${state} · 1 comment` });
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });

  await expect.element(marker).toHaveAttribute("aria-expanded", "false");
  await expect.element(card("Resolved")).not.toBeInTheDocument();

  await screen.rerender(withThread(true, false, true));
  await expect.element(marker).toHaveAttribute("aria-expanded", "true");
  await expect.element(card("Resolved")).toHaveAttribute("aria-expanded", "true");
  await screen.rerender(withThread(true));
  await expect.element(card("Resolved")).toBeVisible();
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Unsent");

  // Hidden conversations stay mounted, so the unsent reply is still there.
  await marker.click();
  await expect.element(card("Resolved")).not.toBeInTheDocument();
  await marker.click();
  await expect.element(reply()).toHaveValue("Unsent");
  await marker.click();

  // Seen open and then resolved, it stays until the avatars are clicked.
  await screen.rerender(withThread(false));
  await expect.element(card("Open")).toBeVisible();
  await screen.rerender(withThread(true));
  await expect.element(card("Resolved")).toBeVisible();

  // Stacked view draws a context row once, so both sides' conversations share the avatars.
  await screen.rerender(withThread(true, true));
  await expect
    .element(screen.getByRole("button", { name: "2 resolved conversations" }))
    .toBeVisible();
});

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

it("keeps an unsent reply when the appearance switches between light and dark", async () => {
  setup({ paged: false });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: false });
  setAppearanceMode("dark");
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      setAppearanceMode("system");
    },
  };
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  await using screen = await render(
    <PullRequestCodeTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      reference={detail}
      detail={{
        ...detail,
        capabilities: {
          ...detail.capabilities,
          review: { ...detail.capabilities.review, reply: true },
        },
        viewerPermissions: { ...detail.viewerPermissions, comment: true },
        reviewThreads: [
          {
            id: "thread",
            path: "a.ts",
            line: 3,
            side: "right",
            isResolved: false,
            isOutdated: false,
            comments: [
              {
                id: "comment",
                author: { login: "reviewer", name: null, avatarUrl: null },
                body: "Rename this.",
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
    />,
    { container },
  );
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Unsent");

  setAppearanceMode("light");

  await expect.element(reply()).toHaveValue("Unsent");
});

it("hands panel focus from the loading diff to the diff once the diff workers start", async () => {
  setup({ paged: false });
  let start = () => {};
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  using isInitialized = vi
    .spyOn(WorkerPoolManager.prototype, "isInitialized")
    .mockReturnValue(false);
  using initialize = vi.spyOn(WorkerPoolManager.prototype, "initialize").mockReturnValue(started);
  const container = document.createElement("div");
  container.className = "flex h-[700px] w-[900px]";
  // A conversation off the diff puts a panel where the loading body was, which could reuse its node.
  const withOrphan: PullRequestDetailView = {
    ...detail,
    reviewThreads: [
      {
        id: "thread",
        path: "gone.ts",
        line: 1,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "Rename this.",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
  };
  await using screen = await render(
    <div {...workspaceAreaProps("panel", 4, "Workspace panel")} className="flex flex-1">
      <PullRequestCodeTab
        scrollerRef={() => {}}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        detail={withOrphan}
        selectedCommitOid={null}
        onSelectedCommitChange={() => {}}
        onRefresh={() => {}}
      />
    </div>,
    { container },
  );
  const focus = createWorkspaceFocusController(document);
  using _focus = { [Symbol.dispose]: focus.dispose };
  await expect.element(screen.getByText("Loading pull request diff...")).toBeVisible();
  expect(focus.focus("panel")).toBe(true);

  isInitialized.mockRestore();
  initialize.mockRestore();
  start();
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(container.querySelector(".diff-render-surface")),
  );
});

it("follows whitespace setting changes until the tab toggle overrides it", async () => {
  setup({ paged: false });
  mocks.whitespaceOnly = true;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    diffFilesCollapsed: false,
    diffIgnoreWhitespace: true,
  });
  using _preferences = {
    [Symbol.dispose]() {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    },
  };
  const setIgnoreWhitespace = (diffIgnoreWhitespace: boolean) =>
    act(() => persistClientSettingsPatch({ diffIgnoreWhitespace }, async () => {}));
  const container = document.createElement("div");
  container.className = "h-[700px] w-[900px]";
  await using screen = await render(tab(0), { container });
  const changedLines = () =>
    container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelectorAll('[data-line][data-line-type="change-addition"]').length ?? 0;

  await screen.getByRole("button", { name: "Diff options" }).click();
  const whitespace = page.getByRole("switch", { name: "Hide whitespace changes" });
  await expect.element(whitespace).toBeChecked();
  expect(changedLines()).toBe(0);

  await setIgnoreWhitespace(false);
  await expect.element(whitespace).not.toBeChecked();
  await vi.waitFor(() => expect(changedLines()).toBe(1));

  await whitespace.click();
  await expect.element(whitespace).toBeChecked();
  await vi.waitFor(() => expect(changedLines()).toBe(0));

  await setIgnoreWhitespace(true);
  await setIgnoreWhitespace(false);
  await expect.element(whitespace).toBeChecked();
  expect(changedLines()).toBe(0);
});
