import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestDetailView,
  type PullRequestStack,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { ToastProvider } from "~/components/ui/toast";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { readPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, render } from "../../../test/render";

const { command, newThread, permissions, prepareThread, reads, serverConfigs, shown, stack } =
  vi.hoisted(() => ({
    command: vi.fn(),
    newThread: vi.fn(),
    permissions: { checkout: true, operate: true },
    prepareThread: vi.fn(),
    reads: { diff: [] as unknown[] },
    serverConfigs: new Map<
      EnvironmentId,
      { environment: { capabilities: Record<string, never> } }
    >(),
    shown: { detail: null as PullRequestDetailView | null },
    stack: {
      data: null as PullRequestStack | null,
      isFresh: true,
      isPending: false,
      error: null as string | null,
      notice: null as string | null,
    },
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
    activityQuery: { isPending: false, refresh: vi.fn(), error: null },
    activity: null,
    sharedSummary: shown.detail,
    coreDetail: shown.detail,
    detail: shown.detail,
  })) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => serverConfigs) as never,
}));
vi.mock(import("~/state/usePullRequestStack"), async (original) => ({
  ...(await original()),
  usePullRequestStack: (() => ({
    ...stack,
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
const panel = (attach = false, reference = detail, shortcutsEnabled = false, tabOnPage = false) => (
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
  />
);

function setup() {
  permissions.checkout = true;
  permissions.operate = true;
  reads.diff = [];
  serverConfigs.clear();
  shown.detail = detail;
  stack.data = null;
  stack.isFresh = true;
  stack.isPending = false;
  stack.error = null;
  stack.notice = null;
  command.mockReset();
  newThread.mockReset();
  prepareThread.mockReset();
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  useGuideRunStore.setState(useGuideRunStore.getInitialState());
}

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

it("hides single-PR Disable auto-merge when stack auto-merge owns cancel, but keeps it when stack lookup fails", async () => {
  setup();
  serverConfigs.set(environmentId, { environment: { capabilities: {} } });
  const armedDetail: PullRequestDetailView = {
    ...detail,
    mergeability: "mergeable",
    autoMergeEnabled: true,
    mergeCapabilities: { merge: false, squash: true, rebase: false },
    capabilities: {
      ...detail.capabilities,
      stacks: true,
      stackActions: true,
      stackAutoMerge: true,
      actions: ["merge", "enable-auto-merge", "disable-auto-merge"],
      mergeMethods: ["squash"],
    },
    viewerPermissions: {
      ...detail.viewerPermissions,
      actions: ["merge", "enable-auto-merge", "disable-auto-merge"],
    },
  };
  shown.detail = armedDetail;
  stack.data = {
    id: "stack-1",
    number: 1,
    url: "https://github.com/owner/repo/stack/1",
    base: "main",
    layers: [
      { number: armedDetail.number, headBranch: "feature", headSha: "abc123", state: "open" },
    ],
  };

  await using screen = await render(panel(false, armedDetail));
  await screen.getByRole("button", { name: "Stack 1, layer 1 of 1" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Cancel stack auto-merge" }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");

  await screen.getByRole("button", { name: "More pull request actions" }).click();
  await expect.element(page.getByRole("menuitem", { name: "Open on GitHub" })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "Disable auto-merge" }))
    .not.toBeInTheDocument();

  stack.data = null;
  stack.isFresh = false;
  stack.error = "Stack lookup failed";
  await screen.rerender(panel(false, armedDetail));
  await expect.element(screen.getByRole("button", { name: "Retry stack lookup" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Disable auto-merge" })).toBeVisible();
});
