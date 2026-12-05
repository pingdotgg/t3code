import { RegistryContext } from "@effect/atom-react";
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
import appCss from "~/index.css?inline";
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { ToastProvider } from "~/components/ui/toast";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { readPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { isMacPlatform } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, fakeTimers, render } from "../../../test/render";

const { command, createCheckoutBranch, newThread, permissions, prepareThread, reads, shown } =
  vi.hoisted(() => ({
    command: vi.fn(),
    createCheckoutBranch: vi.fn(),
    newThread: vi.fn(),
    permissions: { checkout: true, operate: true },
    prepareThread: vi.fn(),
    reads: { diff: [] as unknown[] },
    shown: { detail: null as PullRequestDetailView | null },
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
    activityQuery: { isPending: false, refresh: vi.fn(), error: null },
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

import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";
import { CommandDialog, CommandDialogPopup } from "../ui/command";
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
  shown.detail = detail;
  command.mockReset();
  createCheckoutBranch.mockReset();
  newThread.mockReset();
  prepareThread.mockReset();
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

it("can still add conflict resolution to an existing composer without checkout scopes", async () => {
  setup();
  permissions.checkout = false;
  permissions.operate = false;
  await using screen = await render(panel(true));
  const resolve = screen.getByRole("button", { name: "Resolve conflicts" });
  await expect.element(resolve).toBeEnabled();
  await act(() => resolve.click());
  const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
  expect(draft?.prompt).toContain("conflicts");
  expect(draft?.prompt).toContain(detail.url);
});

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

it("reads the first diff page once the pointer rests on the Code tab", async () => {
  setup();
  await using screen = await render(panel());
  using _timers = fakeTimers({ now: 0 });
  const code = screen.getByRole("button", { name: "Code", exact: true });
  await expect.element(code).toBeVisible();

  // userEvent advances fake timers while it runs (vitest#11242), blurring the 150 ms boundary.
  await act(() => code.element().dispatchEvent(new PointerEvent("pointerover", { bubbles: true })));
  await act(() => vi.advanceTimersByTime(149));
  expect(reads.diff).toEqual([]);
  await act(() => vi.advanceTimersByTime(1));
  // The page the Code tab reads first, keyed as the tab keys it, so a click paints from it.
  expect(reads.diff).toContainEqual({
    environmentId,
    input: { projectId: detail.projectId, repository: detail.repository, number: detail.number },
  });
});

it("keeps a screen reader's place when scrolling the description condenses the header", async () => {
  setup();
  shown.detail = {
    ...detail,
    body: Array.from({ length: 80 }, (_, line) => `Line ${line}`).join("\n\n"),
  };
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  const controller = createWorkspaceFocusController(document);
  using _controller = { [Symbol.dispose]: () => controller.dispose() };
  await using screen = await render(
    <div {...workspaceAreaProps("pull-requests", 1)} className="flex h-[600px] flex-col">
      {panel()}
    </div>,
  );
  const openOnHost = screen.getByRole("button", { name: "Open pull request #1 on host" });
  await expect.element(openOnHost).toBeVisible();
  const expanded = openOnHost.element() as HTMLButtonElement;
  expanded.focus();
  await expect.element(screen.getByText("Line 79")).toBeInTheDocument();
  let scroller = screen.getByText("Line 79").element().parentElement;
  while (scroller && getComputedStyle(scroller).overflowY !== "auto") {
    scroller = scroller.parentElement;
  }
  using _timers = fakeTimers();
  using moves = vi.spyOn(HTMLElement.prototype, "focus");
  // Browse mode scrolls a heading into view without moving DOM focus.
  await act(() => {
    scroller!.scrollTop = scroller!.scrollHeight;
  });
  await vi.waitFor(() => expect(expanded.closest("[inert]")).not.toBeNull());
  await act(() => vi.advanceTimersToNextFrame());
  // A programmatic focus() pulls the screen reader's browse cursor back to the header.
  expect(moves).not.toHaveBeenCalled();
});

it("leaves the copy-number shortcut alone in background threads and keybinding capture fields", async () => {
  setup();
  const received: boolean[] = [];
  const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  const shortcut = `{${mod}>}{Shift>}K{/Shift}{/${mod}}`;
  const onKeyDown = (event: { key: string; defaultPrevented: boolean }) => {
    if (event.key.toLowerCase() === "k") received.push(event.defaultPrevented);
  };
  const view = (background: boolean) => (
    <>
      <BackgroundThreadContext value={background}>
        {panel(false, detail, true)}
      </BackgroundThreadContext>
      <input aria-label="Keybinding" data-keybinding-capture="" readOnly onKeyDown={onKeyDown} />
      <button type="button" onKeyDown={onKeyDown}>
        Outside
      </button>
    </>
  );

  await using screen = await render(view(false));
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const outside = screen.getByRole("button", { name: "Outside" });
  const capture = screen.getByRole("textbox", { name: "Keybinding" });

  await userEvent.click(outside);
  await userEvent.keyboard(shortcut);
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("#1"));
  expect(received).toEqual([]);

  write.mockClear();
  await userEvent.click(capture);
  await userEvent.keyboard(shortcut);
  expect(write).not.toHaveBeenCalled();
  expect(received).toEqual([false]);

  await screen.rerender(view(true));
  await userEvent.click(outside);
  await userEvent.keyboard(shortcut);
  expect(write).not.toHaveBeenCalled();
  expect(received).toEqual([false, false]);
});

it("keeps each pull request's selected detail tab when switching pull requests on the page", async () => {
  setup();
  const pr1: PullRequestDetailView = { ...detail, number: 101 };
  const pr2: PullRequestDetailView = { ...detail, number: 102 };
  const show = (pr: PullRequestDetailView) => {
    shown.detail = pr;
    return <div key={pr.number}>{panel(false, pr, false, true)}</div>;
  };

  await using screen = await render(show(pr1));
  const tabButton = (name: "Summary" | "Timeline" | "Code") =>
    screen.getByRole("button", { name, exact: true });
  await expect.element(tabButton("Summary")).toHaveAttribute("aria-pressed", "true");
  await tabButton("Code").click();
  await expect.element(tabButton("Code")).toHaveAttribute("aria-pressed", "true");

  await screen.rerender(show(pr2));
  await expect.element(tabButton("Summary")).toHaveAttribute("aria-pressed", "true");
  await tabButton("Timeline").click();
  await expect.element(tabButton("Timeline")).toHaveAttribute("aria-pressed", "true");

  await screen.rerender(show(pr1));
  await expect.element(tabButton("Code")).toHaveAttribute("aria-pressed", "true");

  await screen.rerender(show(pr2));
  await expect.element(tabButton("Timeline")).toHaveAttribute("aria-pressed", "true");
});

it("closes the pull request composer when a command dialog opens and keeps the draft", async () => {
  setup();
  shown.detail = {
    ...detail,
    capabilities: { ...detail.capabilities, comment: true },
    viewerPermissions: { ...detail.viewerPermissions, comment: true },
  };
  const view = (dialogOpen: boolean) => (
    <>
      {panel()}
      <CommandDialog open={dialogOpen}>
        <CommandDialogPopup aria-label="Command palette" />
      </CommandDialog>
    </>
  );
  await using screen = await render(view(false));

  const trigger = page.getByRole("button", { name: "Comment on pull request" });
  await userEvent.click(trigger);
  const commentField = page.getByLabelText("Comment on this pull request");
  await expect.element(commentField).toBeVisible();
  await userEvent.type(commentField, "Draft comment check");
  await expect.element(commentField).toHaveValue("Draft comment check");

  await screen.rerender(view(true));
  await vi.waitFor(() => {
    const composer = document.querySelector('[aria-label="Pull request composer"]');
    expect(composer).not.toBeNull();
    expect(composer).not.toHaveAttribute("data-open");
  });

  await screen.rerender(view(false));
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="command-dialog-popup"]')).toBeNull();
  });
  await userEvent.click(trigger);
  await expect.element(commentField).toBeVisible();
  await expect.element(commentField).toHaveValue("Draft comment check");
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

it("closes the base-branch freshness popover when scrolling swaps the header", async () => {
  setup();
  const staleDetail: PullRequestDetailView = {
    ...detail,
    number: 42,
    url: "https://github.com/owner/repo/pull/42",
    mergeability: "mergeable",
    baseComparison: "behind",
    behindBy: 3,
    body: Array.from({ length: 80 }, (_, line) => `Line ${line}`).join("\n\n"),
    capabilities: { ...detail.capabilities, updateMethods: ["merge"] },
    viewerPermissions: { ...detail.viewerPermissions, updateMethods: ["merge"] },
  };
  shown.detail = staleDetail;
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  using _style = { [Symbol.dispose]: () => style.remove() };
  await using screen = await render(
    <div className="flex h-[600px] flex-col">{panel(false, staleDetail)}</div>,
  );
  const triggers = screen.getByRole("button", {
    name: "This branch is out-of-date with main by 3 commits.",
  });
  const condensedTrigger = triggers.nth(0);
  const expandedTrigger = triggers.nth(1);
  await expect.element(expandedTrigger).toBeVisible();
  const expandedButton = expandedTrigger.element();
  const condensedButton = condensedTrigger.element();
  await expect.element(screen.getByText("Line 79")).toBeInTheDocument();
  let scroller = screen.getByText("Line 79").element().parentElement;
  while (scroller && getComputedStyle(scroller).overflowY !== "auto") {
    scroller = scroller.parentElement;
  }
  const popover = page.getByText("Changes can be cleanly merged.");
  const scrollTo = (top: number) =>
    act(() => {
      scroller!.scrollTop = top;
    });

  await userEvent.click(expandedTrigger);
  await expect.element(popover).toBeVisible();

  await scrollTo(scroller!.scrollHeight);
  await vi.waitFor(() => expect(expandedButton.closest("[inert]")).not.toBeNull());
  await expect.element(popover).not.toBeInTheDocument();
  await userEvent.hover(screen.getByText("Line 79"));

  await scrollTo(0);
  await vi.waitFor(() => expect(expandedButton.closest("[inert]")).toBeNull());
  await expect.element(popover).not.toBeInTheDocument();

  await scrollTo(scroller!.scrollHeight);
  await vi.waitFor(() => expect(condensedButton.closest("[inert]")).toBeNull());
  await expect.element(condensedTrigger).toBeVisible();
  await userEvent.click(condensedTrigger);
  await expect.element(popover).toBeVisible();

  await scrollTo(0);
  await vi.waitFor(() => expect(condensedButton.closest("[inert]")).not.toBeNull());
  await expect.element(popover).not.toBeInTheDocument();
  await userEvent.hover(screen.getByText("Line 0"));

  await scrollTo(scroller!.scrollHeight);
  await vi.waitFor(() => expect(condensedButton.closest("[inert]")).toBeNull());
  await expect.element(popover).not.toBeInTheDocument();
});
