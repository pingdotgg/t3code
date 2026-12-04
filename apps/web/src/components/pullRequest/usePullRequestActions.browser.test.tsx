import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestRef,
} from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { Cause } from "effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { readPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ToastProvider } from "../ui/toast";
import type { EnvironmentPullRequestEntry } from "./pullRequestList.logic";
import { PullRequestSpeedActions, PullRequestSpeedModeContext } from "./PullRequestSpeedActions";
import {
  usePullRequestActionRunner,
  usePullRequestCloseBatch,
  usePullRequestHandoffs,
} from "./usePullRequestActions";

const state = vi.hoisted(() => ({
  runAction: vi.fn(),
  newThread: vi.fn(),
  prepareThread: vi.fn(),
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      runAction: {
        ...actual.pullRequestEnvironment.runAction,
        permissionAtom: (environmentId: EnvironmentId | null) =>
          environmentId === EnvironmentId.make("readonly") ? denied : allowed,
      },
    },
  };
});
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => state.runAction) as never,
}));
vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("~/state/sourceControlActions"), () => ({
  usePreparePullRequestThreadAction: (() => ({ run: state.prepareThread })) as never,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function MergeButton({ reference }: { reference: PullRequestRef }) {
  const { actionPending, pendingAction, perform } = usePullRequestActionRunner({
    environmentId: EnvironmentId.make("environment"),
    reference,
    headSha: `head-${reference.number}`,
    terminology: sourceControlClients.get(undefined).changeRequest,
  });
  return (
    <button type="button" disabled={actionPending} onClick={() => void perform("merge")}>
      {pendingAction === "merge" ? "Merging..." : "Merge"}
    </button>
  );
}

function setup() {
  state.runAction.mockReset();
  state.newThread.mockReset();
  state.prepareThread.mockReset();
}

it("keeps pending merges with their pull request when navigating between threads", async () => {
  setup();
  const first: PullRequestRef = {
    projectId: ProjectId.make("project"),
    repository: "owner/repo",
    number: 1,
  };
  const second = { ...first, number: 2 };
  const firstResult = deferred<{ _tag: "Success"; value: void }>();
  const secondResult = deferred<{ _tag: "Success"; value: void }>();
  state.runAction
    .mockReturnValueOnce(firstResult.promise)
    .mockReturnValueOnce(secondResult.promise);
  await using screen = await render(<MergeButton reference={first} />);
  const button = screen.getByRole("button");

  await userEvent.click(button);
  await expect.element(button).toHaveTextContent("Merging...");
  await screen.rerender(
    <MergeButton reference={{ ...first, projectId: ProjectId.make("other-project") }} />,
  );
  await expect.element(button).toHaveTextContent("Merge");
  await expect.element(button).toBeEnabled();
  await screen.rerender(<MergeButton reference={first} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await expect.element(button).toBeDisabled();
  await screen.rerender(<MergeButton reference={second} />);
  await expect.element(button).toHaveTextContent("Merge");
  await expect.element(button).toBeEnabled();
  await userEvent.click(button);
  expect(state.runAction).toHaveBeenCalledTimes(2);
  // Each merge is pinned to the head its own row showed.
  expect(state.runAction.mock.calls.map(([call]) => call.input.expectedHeadSha)).toEqual([
    "head-1",
    "head-2",
  ]);

  await screen.rerender(<MergeButton reference={first} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await expect.element(button).toBeDisabled();
  await act(async () => {
    firstResult.resolve({ _tag: "Success", value: undefined });
    await firstResult.promise;
  });
  await expect.element(button).toHaveTextContent("Merge");
  await screen.rerender(<MergeButton reference={second} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await act(async () => {
    secondResult.resolve({ _tag: "Success", value: undefined });
    await secondResult.promise;
  });
  await expect.element(button).toHaveTextContent("Merge");
});

function FixChecksButton({ mode = "worktree" }: { mode?: "worktree" | "local" }) {
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: EnvironmentId.make("environment"),
    detail: {
      projectId: ProjectId.make("project"),
      workspaceRoot: "/repo",
      url: "https://github.com/owner/repo/pull/1",
    },
  });
  return (
    <button
      type="button"
      disabled={handoff !== null}
      onClick={() => void startHandoff("fix", { prompt: "Fix the checks" }, mode)}
    >
      Fix
    </button>
  );
}

it.each([
  ["button", "worktree"],
  ["escape", "worktree"],
  ["button", "local"],
] as const)(
  "stops a pull request handoff when its loading toast is dismissed via %s (%s)",
  async (dismissVia, mode) => {
    setup();
    const draftId = DraftId.make(`draft-dismiss-${dismissVia}-${mode}`);
    const threadId = ThreadId.make(`thread-dismiss-${dismissVia}-${mode}`);
    const prepared = deferred<{
      _tag: "Success";
      value: {
        branch: string;
        worktreePath: string;
        isOnPullRequestHead: boolean;
        pullRequest: { url: string };
      };
    }>();
    state.newThread.mockImplementation(async (projectRef) => {
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
          threadId,
        });
      return { draftId, threadId };
    });
    state.prepareThread.mockReturnValueOnce(prepared.promise);
    await using screen = await render(
      <ToastProvider>
        <FixChecksButton mode={mode} />
      </ToastProvider>,
    );

    const fixButton = screen.getByRole("button", { name: "Fix" });
    await userEvent.click(fixButton);
    const toast = screen.getByRole("dialog", { name: "Preparing the pull request checkout..." });
    await expect.element(toast).toBeVisible();
    await vi.waitFor(() => {
      expect(state.prepareThread).toHaveBeenCalledTimes(1);
    });
    const waitingSend = readPendingWorkspaceDefault(draftId);
    expect(waitingSend).not.toBeNull();
    if (dismissVia === "button") {
      await userEvent.click(toast.getByRole("button", { name: "Dismiss notification" }));
    } else {
      await userEvent.click(toast.getByText("Preparing the pull request checkout..."));
      await expect.element(toast).toHaveFocus();
      await userEvent.keyboard("{Escape}");
    }
    await expect.element(toast).not.toBeInTheDocument();
    await expect.element(fixButton).toBeDisabled();
    if (mode === "worktree") {
      await expect(waitingSend).resolves.toBe(false);
      expect(readPendingWorkspaceDefault(draftId)).toBeNull();
    } else {
      // A local checkout still moves the project's ref, so the draft's send keeps waiting.
      expect(readPendingWorkspaceDefault(draftId)).toBe(waitingSend);
    }

    await act(async () => {
      prepared.resolve({
        _tag: "Success",
        value: {
          branch: "pr-1",
          worktreePath: "/repo-worktrees/pr-1",
          isOnPullRequestHead: true,
          pullRequest: { url: "https://github.com/owner/repo/pull/1" },
        },
      });
      await prepared.promise;
    });

    await expect.element(fixButton).toBeEnabled();
    await expect(waitingSend).resolves.toBe(false);
    await vi.waitFor(() => {
      expect(useComposerDraftStore.getState().getDraftSession(draftId)?.branch ?? null).toBeNull();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "").toBe("");
    });
  },
);

function CheckOutButton({
  number = 1,
  label = "Check out",
  prompt,
}: {
  number?: number;
  label?: string;
  prompt?: string;
}) {
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: EnvironmentId.make("environment"),
    detail: {
      projectId: ProjectId.make("project"),
      workspaceRoot: "/repo",
      url: `https://github.com/owner/repo/pull/${number}`,
    },
  });
  return (
    <button
      type="button"
      disabled={handoff !== null}
      onClick={() => void startHandoff("checkout", prompt === undefined ? null : { prompt })}
    >
      {label}
    </button>
  );
}

it("clears a superseded checkout without adding its task to the draft", async () => {
  setup();
  const draftId = DraftId.make("shared-checkout-draft");
  const threadId = ThreadId.make("shared-checkout-thread");
  state.newThread.mockImplementation(async (projectRef) => {
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
        threadId,
      });
    return { draftId, threadId };
  });
  const success = (number: number) => ({
    _tag: "Success" as const,
    value: {
      branch: `pr-${number}`,
      worktreePath: `/repo-worktrees/pr-${number}`,
      isOnPullRequestHead: true,
      pullRequest: { url: `https://github.com/owner/repo/pull/${number}` },
    },
  });
  const first = deferred<ReturnType<typeof success>>();
  const second = deferred<ReturnType<typeof success>>();
  state.prepareThread.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await using screen = await render(
    <ToastProvider>
      <CheckOutButton label="First checkout" prompt="Review the first pull request" />
      <CheckOutButton number={2} label="Second checkout" />
    </ToastProvider>,
  );
  const firstButton = screen.getByRole("button", { name: "First checkout" });
  const secondButton = screen.getByRole("button", { name: "Second checkout" });
  await userEvent.click(firstButton);
  await userEvent.click(secondButton);
  await expect.element(secondButton).toBeDisabled();

  await act(async () => first.resolve(success(1)));

  await expect.element(firstButton).toBeEnabled();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "").toBe("");

  await act(async () => second.resolve(success(2)));

  await expect.element(screen.getByRole("dialog", { name: "Checked out" })).toBeVisible();
  await expect
    .element(screen.getByRole("dialog", { name: "Preparing the pull request checkout..." }))
    .not.toBeInTheDocument();
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.branch).toBe("pr-2");
});

it("moves the draft the user typed into during a checkout onto the checkout", async () => {
  setup();
  const prepared = deferred<{
    _tag: "Success";
    value: {
      branch: string;
      worktreePath: string;
      isOnPullRequestHead: boolean;
      pullRequest: { url: string };
    };
  }>();
  // Like the real handler: a draft with user content is not reused, so a later call opens another.
  state.newThread.mockImplementation(
    async (projectRef, options?: { branch?: string; worktreePath?: string }) => {
      const store = useComposerDraftStore.getState();
      const draftId = DraftId.make(options === undefined ? "draft-opened" : "draft-pointed");
      store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
        threadId: ThreadId.make(`thread-${draftId}`),
        branch: options?.branch ?? null,
        worktreePath: options?.worktreePath ?? null,
      });
      return { draftId, threadId: ThreadId.make(`thread-${draftId}`) };
    },
  );
  state.prepareThread.mockReturnValueOnce(prepared.promise);
  await using screen = await render(
    <ToastProvider>
      <CheckOutButton />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Check out" }));
  await expect.poll(() => state.prepareThread.mock.calls.length).toBe(1);
  const opened = DraftId.make("draft-opened");
  useComposerDraftStore.getState().setPrompt(opened, "Review this pull request");
  // A send from this draft waits for the checkout.
  expect(readPendingWorkspaceDefault(opened)).not.toBeNull();
  await act(async () => {
    prepared.resolve({
      _tag: "Success",
      value: {
        branch: "pr-1",
        worktreePath: "/repo-worktrees/pr-1",
        isOnPullRequestHead: true,
        pullRequest: { url: "https://github.com/owner/repo/pull/1" },
      },
    });
    await prepared.promise;
  });
  await expect.element(screen.getByRole("dialog", { name: "Checked out" })).toBeVisible();

  expect(useComposerDraftStore.getState().getComposerDraft(opened)?.prompt).toBe(
    "Review this pull request",
  );
  expect(useComposerDraftStore.getState().getDraftSession(opened)).toMatchObject({
    branch: "pr-1",
    worktreePath: "/repo-worktrees/pr-1",
  });
  expect(readPendingWorkspaceDefault(opened)).toBeNull();
});

it("keeps the destination branch and skips the task when checkout succeeds after a move", async () => {
  setup();
  const draftId = DraftId.make("draft-moved-during-checkout");
  const threadId = ThreadId.make("thread-moved-during-checkout");
  const store = useComposerDraftStore.getState();
  const prepared = Promise.withResolvers<{
    _tag: "Success";
    value: {
      branch: string;
      worktreePath: string;
      isOnPullRequestHead: boolean;
      pullRequest: { url: string };
    };
  }>();
  state.newThread.mockImplementation(async (projectRef) => {
    store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
      threadId,
    });
    return { draftId, threadId };
  });
  state.prepareThread.mockReturnValueOnce(prepared.promise);
  await using screen = await render(
    <ToastProvider>
      <FixChecksButton />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Fix" }));
  await expect.poll(() => state.prepareThread.mock.calls.length).toBe(1);
  store.setPrompt(draftId, "My draft");
  const waitingSend = readPendingWorkspaceDefault(draftId);

  const destination = scopeProjectRef(EnvironmentId.make("environment"), ProjectId.make("other"));
  store.setLogicalProjectDraftThreadId(scopedProjectKey(destination), destination, draftId, {
    branch: "destination",
  });
  // A waiting send is released as soon as the draft moves, before the checkout finishes.
  await expect(waitingSend).resolves.toBe("moved");

  await act(async () => {
    prepared.resolve({
      _tag: "Success",
      value: {
        branch: "pr-1",
        worktreePath: "/repo-worktrees/pr-1",
        isOnPullRequestHead: true,
        pullRequest: { url: "https://github.com/owner/repo/pull/1" },
      },
    });
    await prepared.promise;
  });
  await expect
    .element(screen.getByRole("dialog", { name: "Preparing the pull request checkout..." }))
    .not.toBeInTheDocument();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("My draft");
  expect(store.getDraftSession(draftId)).toMatchObject({
    projectId: destination.projectId,
    branch: "destination",
    worktreePath: null,
  });
});

function batchPullRequestEntry(number: number): EnvironmentPullRequestEntry {
  return {
    environmentId: EnvironmentId.make("environment"),
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("project"),
    projectTitle: "repo",
    repository: "owner/repo",
    number,
    title: `Pull request ${number}`,
    url: `https://github.com/owner/repo/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `pr-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
  };
}

function BatchCloseButton({ entries }: { entries: readonly EnvironmentPullRequestEntry[] }) {
  const { close } = usePullRequestCloseBatch(() => {});
  return (
    <button type="button" onClick={() => void close(entries)}>
      Close batch
    </button>
  );
}

it("uses singular wording when a single-entry batch close fails and plural for multi-entry batches", async () => {
  setup();
  state.runAction
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Permission denied")),
    })
    .mockResolvedValueOnce({ _tag: "Success", value: undefined })
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Permission denied")),
    });

  await using screen = await render(
    <ToastProvider>
      <BatchCloseButton entries={[batchPullRequestEntry(1)]} />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Close batch" }));
  const firstToast = page.getByRole("dialog");
  await expect
    .element(page.getByRole("dialog", { name: "Closed 0 of 1 pull request", exact: true }))
    .toBeVisible();
  await userEvent.click(firstToast.getByRole("button", { name: "Dismiss notification" }));
  await expect.element(firstToast).not.toBeInTheDocument();

  await screen.rerender(
    <ToastProvider>
      <BatchCloseButton entries={[batchPullRequestEntry(2), batchPullRequestEntry(3)]} />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Close batch" }));
  await expect
    .element(page.getByRole("dialog", { name: "Closed 1 of 2 pull requests", exact: true }))
    .toBeVisible();
});

it("keeps a stacked Merge quick action non-actionable while showing its tooltip on hover and focus", async () => {
  setup();
  const stackedEntry = {
    ...batchPullRequestEntry(1),
    stack: { number: 1, position: 1, size: 2 },
  };
  const hostActions = new Set(["close", "merge"] as const);
  const terminology = sourceControlClients.get("github").changeRequest;
  const renderActions = (closing = false, environmentId = stackedEntry.environmentId) => (
    <SharedTooltipProvider>
      <PullRequestSpeedModeContext value={true}>
        <PullRequestSpeedActions
          entry={{ ...stackedEntry, environmentId }}
          hostActions={hostActions}
          terminology={terminology}
          closing={closing}
        />
      </PullRequestSpeedModeContext>
    </SharedTooltipProvider>
  );

  await using screen = await render(renderActions());
  const close = screen.getByRole("button", { name: "Close #1" });
  const merge = screen.getByRole("button", { name: "Merge #1" });
  const stackTooltip = page.getByText("Open this pull request to merge its stack", { exact: true });

  await expect.element(merge).not.toHaveAttribute("disabled");
  await expect.element(merge).toHaveAttribute("aria-disabled", "true");
  await expect
    .element(merge)
    .toHaveAttribute("aria-description", "Open this pull request to merge its stack");

  await userEvent.hover(merge);
  await expect.element(stackTooltip).toBeVisible();
  await userEvent.unhover(merge);
  await expect.element(stackTooltip).not.toBeInTheDocument();

  close.element().focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(merge).toHaveFocus();
  await expect.element(stackTooltip).toBeVisible();

  await userEvent.click(merge, { force: true });
  merge.element().focus();
  await userEvent.keyboard("{Enter} ");
  expect(state.runAction).not.toHaveBeenCalled();

  await screen.rerender(renderActions(true));
  await expect.element(merge).toHaveAttribute("disabled");

  await screen.rerender(renderActions(false, EnvironmentId.make("readonly")));
  await expect.element(merge).toHaveAttribute("disabled");
});
