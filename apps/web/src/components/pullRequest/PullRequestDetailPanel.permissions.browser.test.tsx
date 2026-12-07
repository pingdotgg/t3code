import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { PULL_REQUEST_ACTIVITY_STALE_TIME_MS } from "@t3tools/client-runtime/state/pull-requests";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestDetailView,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { ToastProvider } from "~/components/ui/toast";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { readPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, render } from "../../../test/render";

const {
  command,
  createCheckoutBranch,
  executeQuery,
  newThread,
  permissions,
  prepareThread,
  reads,
  shown,
} = vi.hoisted(() => ({
  command: vi.fn(),
  createCheckoutBranch: vi.fn(),
  executeQuery: vi.fn(),
  newThread: vi.fn(),
  permissions: { checkout: true, operate: true },
  prepareThread: vi.fn(),
  reads: { diff: [] as unknown[] },
  shown: { detail: null as PullRequestDetailView | null },
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  executeAtomQuery: ((...args: unknown[]) => executeQuery(...args)) as never,
}));

vi.mock(import("~/state/vcs"), async (original) => ({
  ...(await original()),
  createCheckoutBranchSubscription: createCheckoutBranch,
}));

vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => newThread) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_environmentId: unknown, scope: unknown) =>
    scope === AuthOrchestrationOperateScope ? permissions.operate : permissions.checkout,
  readEnvironmentScope: (_environmentId: unknown, scope: unknown) =>
    scope === AuthOrchestrationOperateScope ? permissions.operate : permissions.checkout,
}));
vi.mock(import("~/state/sourceControlActions"), async (original) => ({
  ...(await original()),
  usePreparePullRequestThreadAction: (() => ({
    isAllowed: permissions.checkout,
    run: prepareThread,
    error: null,
  })) as never,
}));
vi.mock(import("./usePullRequestDetail"), async (original) => ({
  ...(await original()),
  usePullRequestDetail: (() => ({
    canWriteSourceControl: permissions.checkout,
    detailQuery: { isPending: false, refresh: vi.fn() },
    activityQuery: { isPending: false, refresh: vi.fn(), error: null, dataUpdatedAt: 100 },
    activity: null,
    sharedSummary: shown.detail,
    coreDetail: shown.detail,
    detail: shown.detail,
  })) as never,
}));
vi.mock(import("~/state/usePullRequestStack"), async (original) => ({
  ...(await original()),
  usePullRequestStack: (() => ({
    data: null,
    isFresh: true,
    isPending: false,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      diff: ((target: unknown) => {
        reads.diff.push(target);
        return actual.pullRequestEnvironment.diff(target as never);
      }) as never,
    },
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => command) as never,
}));
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useGuideRunStore } from "./guide/guideRunStore";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "Original description",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "conflicting",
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
  checks: [{ name: "Unit tests", status: "success", description: null, url: null }],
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

const environmentId = EnvironmentId.make("environment");
const draftId = DraftId.make("conflicts-draft");
const panel = (
  attach = false,
  reference = detail,
  shortcutsEnabled = false,
  tabOnPage = false,
  revealUrl?: string,
) => (
  <PullRequestDetailPanel
    environmentId={environmentId}
    reference={reference}
    context="page"
    tabOnPage={tabOnPage}
    shortcutsEnabled={shortcutsEnabled}
    getShortcutContext={() => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
    })}
    {...(attach ? { composerDraftTarget: draftId } : {})}
    {...(revealUrl === undefined ? {} : { revealUrl })}
  />
);

function setup() {
  permissions.checkout = true;
  permissions.operate = true;
  reads.diff = [];
  shown.detail = detail;
  command.mockReset();
  createCheckoutBranch.mockReset();
  executeQuery.mockReset();
  newThread.mockReset();
  prepareThread.mockReset();
  appAtomRegistry.set(
    pullRequestEnvironment.activity({ environmentId, input: detail }),
    AsyncResult.initial(false),
  );
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  useGuideRunStore.setState(useGuideRunStore.getInitialState());
}

it("reads the checkout branch again when the menu reopens", async () => {
  setup();
  shown.detail = { ...detail, headRepositoryNameWithOwner: detail.repository };
  const before = Atom.make(AsyncResult.success({ refName: "feature" }));
  const after = Atom.make(AsyncResult.success({ refName: "main" }));
  createCheckoutBranch.mockReturnValueOnce(() => before).mockReturnValueOnce(() => after);
  await using screen = await render(panel());
  const checkout = screen.getByRole("button", { name: "Check out", exact: true });
  await userEvent.click(checkout);
  const worktree = page.getByRole("menuitem", { name: /In a separate worktree/ });
  await expect.element(worktree.getByText("Checked out here", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await userEvent.click(checkout);
  await expect.element(worktree).toBeEnabled();
});

it.each([
  { branch: "feature", headRepository: "owner/repo", blocked: true },
  { branch: "main", headRepository: "owner/repo", blocked: false },
  { branch: "feature", headRepository: "fork/repo", blocked: false },
])(
  "checks worktree checkout for $headRepository with $branch checked out",
  async ({ branch, headRepository, blocked }) => {
    setup();
    const status = Atom.make(AsyncResult.success({ refName: branch }));
    createCheckoutBranch.mockReturnValue(() => status);
    shown.detail = { ...detail, headRepositoryNameWithOwner: headRepository };
    await using screen = await render(panel());
    await userEvent.click(screen.getByRole("button", { name: "Check out", exact: true }));
    const worktree = page.getByRole("menuitem", { name: /In a separate worktree/ });
    if (blocked) {
      await expect.element(worktree).toBeDisabled();
      await expect.element(worktree.getByText("Checked out here", { exact: true })).toBeVisible();
    } else {
      await expect.element(worktree).toBeEnabled();
    }
    await expect.element(page.getByRole("menuitem", { name: /In this repository/ })).toBeEnabled();
  },
);

it("keeps worktree checkout disabled when the branch read fails and retries on reopen", async () => {
  setup();
  shown.detail = { ...detail, headRepositoryNameWithOwner: detail.repository };
  const failed = Atom.make<AsyncResult.AsyncResult<{ refName: string }, Error>>(
    AsyncResult.fail(new Error("Could not read the branch")),
  );
  const recovered = Atom.make(AsyncResult.success({ refName: "main" }));
  createCheckoutBranch.mockReturnValueOnce(() => failed).mockReturnValueOnce(() => recovered);
  await using screen = await render(panel());
  const checkout = screen.getByRole("button", { name: "Check out", exact: true });
  await userEvent.click(checkout);
  const worktree = page.getByRole("menuitem", { name: /In a separate worktree/ });
  await expect.element(worktree).toBeDisabled();
  await expect
    .element(worktree.getByText("Couldn't check the branch. Reopen the menu to retry."))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await userEvent.click(checkout);
  await expect.element(worktree).toBeEnabled();
});

it.each(["main", "feature"])("reports a branch read failure after reading %s", async (refName) => {
  setup();
  shown.detail = { ...detail, headRepositoryNameWithOwner: detail.repository };
  const success = AsyncResult.success({ refName });
  const branch = Atom.make<AsyncResult.AsyncResult<{ refName: string }, Error>>(success);
  createCheckoutBranch.mockReturnValue(() => branch);
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>{panel()}</RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Check out", exact: true }));
  const worktree = page.getByRole("menuitem", { name: /In a separate worktree/ });
  if (refName === "feature") {
    await expect.element(worktree.getByText("Checked out here", { exact: true })).toBeVisible();
  } else {
    await expect.element(worktree).toBeEnabled();
  }
  await act(() =>
    appAtomRegistry.set(
      branch,
      AsyncResult.fail(new Error("Could not read the branch"), {
        previousSuccess: Option.some(success),
      }),
    ),
  );
  await expect.element(worktree).toBeDisabled();
  await expect
    .element(worktree.getByText("Couldn't check the branch. Reopen the menu to retry."))
    .toBeVisible();
});

it("waits for the local branch only after the checkout menu opens", async () => {
  setup();
  shown.detail = { ...detail, headRepositoryNameWithOwner: detail.repository };
  const branch = Atom.make<AsyncResult.AsyncResult<{ refName: string }, never>>(
    AsyncResult.initial(true),
  );
  createCheckoutBranch.mockReturnValue(() => branch);
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>{panel()}</RegistryContext.Provider>,
  );
  expect(createCheckoutBranch).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Check out", exact: true }));
  await expect
    .element(page.getByRole("menuitem", { name: /In a separate worktree/ }))
    .toBeDisabled();
  expect(createCheckoutBranch).toHaveBeenCalledOnce();
  await expect.element(page.getByRole("menuitem", { name: /In this repository/ })).toBeEnabled();
  await act(() => appAtomRegistry.set(branch, AsyncResult.success({ refName: "main" })));
  await expect
    .element(page.getByRole("menuitem", { name: /In a separate worktree/ }))
    .toBeEnabled();
});

it.each([AuthSourceControlWriteScope, AuthOrchestrationOperateScope])(
  "disables conflict checkout when the connection loses %s",
  async (scope) => {
    setup();
    await using screen = await render(panel());
    const resolve = screen.getByRole("button", { name: "Resolve conflicts" });
    await expect.element(resolve).toBeEnabled();
    if (scope === AuthSourceControlWriteScope) permissions.checkout = false;
    else permissions.operate = false;
    await screen.rerender(panel());
    await expect.element(resolve).toBeDisabled();
  },
);

it("keeps a merge and a review on the head the reader was shown until they load new commits", async () => {
  setup();
  command.mockResolvedValue({ _tag: "Success", value: undefined });
  const at = (headSha: string): PullRequestDetailView => ({
    ...detail,
    headSha,
    mergeability: "mergeable",
    mergeCapabilities: { merge: false, squash: true, rebase: false },
    capabilities: {
      ...detail.capabilities,
      actions: ["merge"],
      mergeMethods: ["squash"],
      review: { ...detail.capabilities.review, verdicts: ["approve"] },
    },
    viewerPermissions: { ...detail.viewerPermissions, actions: ["merge"], verdicts: ["approve"] },
  });
  const sent = (key: "action" | "verdict") =>
    command.mock.calls.flatMap(([call]) =>
      call?.input?.[key] === undefined ? [] : [call.input.expectedHeadSha],
    );
  const merge = async () => {
    await screen.getByRole("button", { name: "Squash and merge" }).click();
    await screen.getByRole("button", { name: "Confirm merge?" }).click();
  };
  shown.detail = at("shown-head");
  await using screen = await render(panel());
  await expect.element(screen.getByRole("button", { name: "Squash and merge" })).toBeVisible();
  // A background refresh brings a push the reader has not looked at.
  shown.detail = at("pushed-head");
  await screen.rerender(panel());
  await expect.element(screen.getByText(/still applies to shown-h/)).toBeVisible();
  await merge();
  await screen.getByRole("button", { name: "Review pull request" }).click();
  // The composer popup is portalled outside the rendered tree.
  await page.getByRole("button", { name: "Submit review" }).click();
  await vi.waitFor(() => expect(sent("verdict")).toEqual(["shown-head"]));
  expect(sent("action")).toEqual(["shown-head"]);

  // The pin moves once the reload has been asked of the host, not at the click.
  const reload = Promise.withResolvers<{ _tag: "Success"; value: undefined }>();
  command.mockImplementation((call) =>
    call?.input?.reference === undefined
      ? Promise.resolve({ _tag: "Success", value: undefined })
      : reload.promise,
  );
  await screen.getByRole("button", { name: "Load new commits" }).click();
  await merge();
  await vi.waitFor(() => expect(sent("action")).toEqual(["shown-head", "shown-head"]));
  reload.resolve({ _tag: "Success", value: undefined });
  await expect.element(screen.getByText(/still applies to/)).not.toBeInTheDocument();
  await merge();
  await vi.waitFor(() =>
    expect(sent("action")).toEqual(["shown-head", "shown-head", "pushed-head"]),
  );
});

it("stops a detail-panel checkout handoff when its loading toast is dismissed", async () => {
  setup();
  const checkoutDraftId = DraftId.make("detail-dismiss-draft");
  const checkoutThreadId = ThreadId.make("detail-dismiss-thread");
  const prepared = Promise.withResolvers<{
    _tag: "Success";
    value: {
      branch: string;
      worktreePath: string;
      isOnPullRequestHead: boolean;
      pullRequest: { url: string };
    };
  }>();
  newThread.mockImplementation(async (projectRef) => {
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, checkoutDraftId, {
        threadId: checkoutThreadId,
      });
    return { draftId: checkoutDraftId, threadId: checkoutThreadId };
  });
  prepareThread.mockReturnValueOnce(prepared.promise);

  await using screen = await render(<ToastProvider>{panel()}</ToastProvider>);
  const resolve = screen.getByRole("button", { name: "Resolve conflicts" });
  await userEvent.click(resolve);
  const toast = page.getByRole("dialog", { name: "Preparing the pull request checkout..." });
  await expect.element(toast).toBeVisible();
  await vi.waitFor(() => {
    expect(prepareThread).toHaveBeenCalledTimes(1);
  });
  const waitingSend = readPendingWorkspaceDefault(checkoutDraftId);
  expect(waitingSend).not.toBeNull();
  await userEvent.click(toast.getByText("Preparing the pull request checkout..."));
  await expect.element(toast).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(toast).not.toBeInTheDocument();
  await expect(waitingSend).resolves.toBe(false);
  expect(readPendingWorkspaceDefault(checkoutDraftId)).toBeNull();

  await act(async () => {
    prepared.resolve({
      _tag: "Success",
      value: {
        branch: "feature",
        worktreePath: "/workspace-worktrees/feature",
        isOnPullRequestHead: true,
        pullRequest: { url: detail.url },
      },
    });
    await prepared.promise;
  });

  await expect.element(resolve).toBeEnabled();
  await vi.waitFor(() => {
    expect(
      useComposerDraftStore.getState().getDraftSession(checkoutDraftId)?.branch ?? null,
    ).toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(checkoutDraftId)?.prompt ?? "").toBe(
      "",
    );
  });
});

it("does not request a host refresh for a missing reveal anchor while the thread is hidden", async () => {
  setup();
  command.mockResolvedValue({ _tag: "Success", value: undefined });
  const revealUrl = `${detail.url}#issuecomment-999`;
  const view = (background: boolean) => (
    <BackgroundThreadContext value={background}>
      {panel(false, detail, false, false, revealUrl)}
    </BackgroundThreadContext>
  );

  await using screen = await render(view(true));
  await act(async () => {
    await Promise.resolve();
  });
  expect(command).not.toHaveBeenCalled();

  // Becoming visible enables activity loading and checks the host once when the item is absent.
  await screen.rerender(view(false));
  await vi.waitFor(() => {
    expect(command).toHaveBeenCalledTimes(1);
  });
});

it("surfaces activity load failure on Fix findings, refreshes expired cached activity, and keeps retries working", async () => {
  setup();
  const now = 100_000;
  using _now = vi.spyOn(Date, "now").mockReturnValue(now);
  const activityAtom = pullRequestEnvironment.activity({ environmentId, input: detail });
  const freshFindingActivity = {
    comments: [],
    commentCount: 1,
    commentsTruncated: false,
    reviewThreads: [
      {
        id: "thread-1",
        path: "src/app.ts",
        line: 5,
        side: "right" as const,
        isResolved: false,
        isOutdated: false,
        comments: [
          {
            id: "comment-1",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: "fix null guard",
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
    commits: [],
  };
  const emptyActivity = {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [],
    commits: [],
  };
  executeQuery
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Host rate limited")),
    })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: freshFindingActivity,
    })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: emptyActivity,
    });

  await using screen = await render(<ToastProvider>{panel(true)}</ToastProvider>);
  const openActions = () =>
    screen.getByRole("button", { name: "More pull request actions" }).click();

  // First click: activity fetch fails -> error toast shown, no empty handoff written, action stays retryable.
  await openActions();
  await page.getByRole("menuitem", { name: "Fix findings in this thread" }).click();
  await expect.element(page.getByText("Could not load pull request activity")).toBeVisible();
  await expect.element(page.getByText("Host rate limited")).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "").toBe("");

  // Second click with expired cached success: forces a refresh instead of reusing stale cached activity.
  appAtomRegistry.set(
    activityAtom,
    AsyncResult.success(emptyActivity, { timestamp: now - PULL_REQUEST_ACTIVITY_STALE_TIME_MS }),
  );
  await openActions();
  const retryItem = page.getByRole("menuitem", { name: "Fix findings in this thread" });
  await expect.element(retryItem).toBeVisible();
  await retryItem.click();
  await vi.waitFor(() => {
    const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
    expect(draft?.prompt).toContain(detail.url);
    expect(draft?.reviewComments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filePath: "src/app.ts",
          text: "reviewer: fix null guard",
        }),
      ]),
    );
  });
  expect(executeQuery).toHaveBeenNthCalledWith(
    2,
    appAtomRegistry,
    activityAtom,
    expect.objectContaining({ refresh: true }),
  );

  // Third click with fresh cached success: reuses the fresh cache without forcing refresh.
  appAtomRegistry.set(
    activityAtom,
    AsyncResult.success(emptyActivity, {
      timestamp: now - PULL_REQUEST_ACTIVITY_STALE_TIME_MS + 1,
    }),
  );
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  await openActions();
  await page.getByRole("menuitem", { name: "Fix findings in this thread" }).click();
  await vi.waitFor(() => {
    const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
    expect(draft?.prompt).toContain(detail.url);
  });
  expect(executeQuery).toHaveBeenNthCalledWith(
    3,
    appAtomRegistry,
    activityAtom,
    expect.objectContaining({ refresh: false }),
  );
});
