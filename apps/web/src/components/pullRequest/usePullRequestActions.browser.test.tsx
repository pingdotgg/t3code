import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId, type PullRequestRef } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { readPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { ToastProvider } from "../ui/toast";
import { PullRequestSpeedActions, PullRequestSpeedModeContext } from "./PullRequestSpeedActions";
import { usePullRequestActionRunner, usePullRequestHandoffs } from "./usePullRequestActions";

const state = vi.hoisted(() => ({
  runAction: vi.fn(),
  newThread: vi.fn(),
  prepareThread: vi.fn(),
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      runAction: { ...actual.pullRequestEnvironment.runAction, permissionAtom: () => allowed },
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
    reference: { ...reference, url: undefined },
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

// regression: the action left out the row's address, so it could reach the twin on another port
it("acts on the merge request at the row's address, apart from its twin on another port", async () => {
  setup();
  const onPort = (port: string) => ({
    environmentId: EnvironmentId.make("environment"),
    projectId: ProjectId.make("project"),
    host: "git.example.test",
    repository: "owner/repo",
    number: 1,
    url: `https://git.example.test${port}/owner/repo/-/merge_requests/1`,
    state: "open" as const,
    isDraft: false,
  });
  const actions = (port: string) => (
    <PullRequestSpeedModeContext value={true}>
      <PullRequestSpeedActions
        entry={onPort(port)}
        hostActions={new Set(["merge", "close"])}
        terminology={sourceControlClients.get(undefined).changeRequest}
      />
    </PullRequestSpeedModeContext>
  );
  const result = deferred<{ _tag: "Success"; value: void }>();
  state.runAction.mockReturnValue(result.promise);
  await using screen = await render(actions(":8443"));
  const merge = screen.getByRole("button", { name: "Merge #1" });
  const close = screen.getByRole("button", { name: "Close #1" });

  await userEvent.click(merge);
  await expect.element(merge).toBeDisabled();
  await screen.rerender(actions(""));
  await expect.element(close).toBeEnabled();
  await userEvent.click(close);
  expect(state.runAction.mock.calls.map(([{ input }]) => [input.action, input.url])).toEqual([
    ["merge", onPort(":8443").url],
    ["close", onPort("").url],
  ]);
  await act(async () => {
    result.resolve({ _tag: "Success", value: undefined });
    await result.promise;
  });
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
  onResult,
}: {
  number?: number;
  label?: string;
  prompt?: string;
  onResult?: (result: "failed" | undefined) => void;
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
      onClick={() =>
        void startHandoff("checkout", prompt === undefined ? null : { prompt }).then(onResult)
      }
    >
      {label}
    </button>
  );
}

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

it("reports a failed checkout so the prompt link can offer it again", async () => {
  setup();
  state.newThread.mockRejectedValueOnce(new Error("no thread"));
  const onResult = vi.fn();
  await using screen = await render(
    <ToastProvider>
      <CheckOutButton onResult={onResult} />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Check out" }));
  await expect.poll(() => onResult.mock.calls).toEqual([["failed"]]);
});
