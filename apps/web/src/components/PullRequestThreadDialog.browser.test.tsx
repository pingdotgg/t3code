import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  GitManagerError,
  type GitResolvePullRequestResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import type { ComposerHandleRef } from "~/composerHandleContext";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { gitEnvironment } from "~/state/git";
import { environmentProjects } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { vcsActionManager, vcsEnvironment } from "~/state/vcs";
import { act, fakeTimers, render } from "../../test/render";
import { BranchToolbarBranchSelector } from "./BranchToolbarBranchSelector";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";
import { useComposerFocus } from "./chat/useComposerFocus";

it("keeps another caller's checkout failure out of the dialog", async () => {
  const target = { environmentId: EnvironmentId.make("checkout-error-test"), cwd: "/repo" };
  const failure = AsyncResult.failure(Cause.fail(new Error("Pull request #42 has local changes.")));
  const reply = Promise.withResolvers<typeof failure>();

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <PullRequestThreadDialog
        {...target}
        open
        initialReference={null}
        threadId={ThreadId.make("checkout-error-test")}
        onOpenChange={() => {}}
        onPrepared={() => {}}
      />
    </AppAtomRegistryProvider>,
  );

  const dialog = page.getByRole("dialog");
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const checkout = vcsActionManager.track(
    appAtomRegistry,
    target,
    { operation: "prepare_pull_request_thread", label: "Preparing pull request thread" },
    () => reply.promise,
  );
  await expect.element(cancel).toBeDisabled();
  await act(async () => {
    reply.resolve(failure);
    await checkout;
  });
  await expect.element(cancel).toBeEnabled();
  expect(dialog.getByText(/Failed to prepare .* request thread\./).query()).toBeNull();
});

it("hides a stale resolution error while debouncing or refetching a pull request reference", async () => {
  const target = { environmentId: EnvironmentId.make("resolution-error-test"), cwd: "/repo" };
  const failure = AsyncResult.failure<GitResolvePullRequestResult, GitManagerError>(
    Cause.fail(
      new GitManagerError({
        operation: "resolvePullRequest",
        cwd: target.cwd,
        detail: "Pull request #99999 not found.",
      }),
    ),
  );
  const failedResolution =
    Atom.make<AsyncResult.AsyncResult<GitResolvePullRequestResult, GitManagerError>>(failure);
  const pendingResolution = Atom.make(
    AsyncResult.initial<GitResolvePullRequestResult, never>(true),
  );
  using _resolve = vi
    .spyOn(gitEnvironment, "pullRequestResolution")
    .mockImplementation(({ input }) =>
      input.reference === "99999" ? failedResolution : pendingResolution,
    );

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <PullRequestThreadDialog
        {...target}
        open
        initialReference="#99999"
        threadId={ThreadId.make("resolution-error-test")}
        onOpenChange={() => {}}
        onPrepared={() => {}}
      />
    </AppAtomRegistryProvider>,
  );

  const dialog = page.getByRole("dialog");
  const resolving = dialog.getByText("Resolving pull request...");
  const staleError = dialog.getByText(/Pull request #99999 not found\./);
  await expect.element(staleError).toBeVisible();

  await act(() => {
    appAtomRegistry.set(failedResolution, AsyncResult.waiting(failure));
  });
  expect(resolving.element()).toBeVisible();
  expect(staleError.query()).toBeNull();

  await act(() => {
    appAtomRegistry.set(failedResolution, failure);
  });
  expect(staleError.element()).toBeVisible();

  using _timers = fakeTimers();
  await userEvent.fill(dialog.getByRole("textbox"), "#123");

  expect(resolving.element()).toBeVisible();
  expect(staleError.query()).toBeNull();

  await act(() => vi.advanceTimersByTime(450));
  await userEvent.fill(dialog.getByRole("textbox"), "#99999");
  await act(() => vi.advanceTimersByTime(450));
  expect(staleError.element()).toBeVisible();
});

it("keeps focus in the dialog when the branch selector opens it", async () => {
  const environmentId = EnvironmentId.make("pr-dialog-focus-env");
  const projectId = ProjectId.make("pr-dialog-focus-project");
  const threadId = ThreadId.make("pr-dialog-focus-thread");
  const draftId = DraftId.make("pr-dialog-focus-draft");
  const cwd = "/repo";
  const projectRef = scopeProjectRef(environmentId, projectId);
  const threadRef = scopeThreadRef(environmentId, threadId);

  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId,
    branch: "main",
    worktreePath: null,
    envMode: "worktree",
  });
  using _clearDraft = {
    [Symbol.dispose]() {
      useComposerDraftStore.getState().clearProjectDraftThreadId(projectRef);
      useComposerDraftStore.getState().clearDraftThread(threadRef);
    },
  };

  const sessionAtom = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
    }),
  );
  const projectAtom = Atom.make({
    id: projectId,
    environmentId,
    title: "Demo Repo",
    workspaceRoot: cwd,
    scripts: [],
  });
  const statusAtom = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: true,
      refName: "main",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  const refsAtom = Atom.make(
    AsyncResult.success({
      refs: [{ name: "main", current: true, isDefault: true }],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 1,
    }),
  );
  const pendingResolution = Atom.make(
    AsyncResult.initial<GitResolvePullRequestResult, never>(true),
  );

  using _session = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockReturnValue(sessionAtom as never);
  using _project = vi
    .spyOn(environmentProjects, "projectAtom")
    .mockReturnValue(projectAtom as never);
  using _status = vi.spyOn(vcsEnvironment, "status").mockReturnValue(statusAtom as never);
  using _listRefs = vi.spyOn(vcsEnvironment, "listRefs").mockReturnValue(refsAtom as never);
  using _resolve = vi
    .spyOn(gitEnvironment, "pullRequestResolution")
    .mockReturnValue(pendingResolution);

  function Harness() {
    const [prDialogRef, setPrDialogRef] = useState<string | null>(null);
    const composerInputRef = useRef<HTMLTextAreaElement>(null);
    const composerHandleRef = useRef({
      focusAtEnd: () => composerInputRef.current?.focus(),
    }) as ComposerHandleRef;
    const { scheduleComposerFocus } = useComposerFocus(composerHandleRef);

    return (
      <AppAtomRegistryProvider>
        <div className="pt-80">
          <textarea aria-label="Composer" ref={composerInputRef} />
          <BranchToolbarBranchSelector
            environmentId={environmentId}
            threadId={threadId}
            draftId={draftId}
            envLocked={false}
            effectiveEnvModeOverride="worktree"
            startFromOrigin={false}
            onStartFromOriginChange={() => {}}
            onCheckoutPullRequestRequest={(reference) => setPrDialogRef(reference)}
            onComposerFocusRequest={scheduleComposerFocus}
          />
        </div>
        <PullRequestThreadDialog
          environmentId={environmentId}
          cwd={cwd}
          open={prDialogRef !== null}
          initialReference={prDialogRef}
          threadId={threadId}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPrDialogRef(null);
          }}
          onPrepared={() => {}}
        />
      </AppAtomRegistryProvider>
    );
  }

  await using _screen = await render(<Harness />);

  await userEvent.click(page.getByRole("combobox", { name: /Branch:/ }));

  const searchInput = page.getByPlaceholder("Search refs...");
  await userEvent.fill(searchInput, "#123");
  await userEvent.click(page.getByRole("option", { name: /Checkout pull request/ }));

  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  const prInput = dialog.getByRole("textbox");
  await userEvent.keyboard("456");

  await expect.element(prInput).toHaveFocus();
  await expect.element(prInput).toHaveValue("456");
});

it("clears the branch search query when selecting or creating a branch with Enter", async () => {
  const environmentId = EnvironmentId.make("branch-enter-clear-env");
  const projectId = ProjectId.make("branch-enter-clear-project");
  const threadId = ThreadId.make("branch-enter-clear-thread");
  const draftId = DraftId.make("branch-enter-clear-draft");
  const cwd = "/repo";
  const projectRef = scopeProjectRef(environmentId, projectId);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const allRefs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    { name: "develop", current: false, isDefault: false, worktreePath: null },
    { name: "feature/login", current: false, isDefault: false, worktreePath: null },
  ];

  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId,
    branch: "main",
    worktreePath: null,
    envMode: "local",
  });
  using _clearDraft = {
    [Symbol.dispose]() {
      useComposerDraftStore.getState().clearProjectDraftThreadId(projectRef);
      useComposerDraftStore.getState().clearDraftThread(threadRef);
    },
  };

  const sessionAtom = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
    }),
  );
  const projectAtom = Atom.make({
    id: projectId,
    environmentId,
    title: "Demo Repo",
    workspaceRoot: cwd,
    scripts: [],
  });
  const statusAtom = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: true,
      refName: "main",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  const makeRefsAtom = (query: string) => {
    const refs = query ? allRefs.filter((ref) => ref.name.includes(query)) : allRefs;
    return Atom.make(
      AsyncResult.success({
        refs,
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: refs.length,
      }),
    );
  };
  const refsAtoms = new Map<string, ReturnType<typeof makeRefsAtom>>();
  const getRefsAtom = (query: string) => {
    const existing = refsAtoms.get(query);
    if (existing) return existing;
    const atom = makeRefsAtom(query);
    refsAtoms.set(query, atom);
    return atom;
  };

  using _session = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockReturnValue(sessionAtom as never);
  using _project = vi
    .spyOn(environmentProjects, "projectAtom")
    .mockReturnValue(projectAtom as never);
  using _status = vi.spyOn(vcsEnvironment, "status").mockReturnValue(statusAtom as never);
  using _listRefs = vi
    .spyOn(vcsEnvironment, "listRefs")
    .mockImplementation(({ input }) => getRefsAtom(input.query ?? "") as never);
  using _refresh = vi
    .spyOn(vcsEnvironment.refreshLocalStatusForPicker, "run")
    .mockReturnValue(Effect.void as never);
  using _switchRef = vi
    .spyOn(vcsEnvironment.switchRef, "run")
    .mockImplementation(
      (_registry, { input }) => Effect.succeed({ refName: input.refName }) as never,
    );
  using _createRef = vi
    .spyOn(vcsEnvironment.createRef, "run")
    .mockImplementation(
      (_registry, { input }) => Effect.succeed({ refName: input.refName }) as never,
    );

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <BranchToolbarBranchSelector
        environmentId={environmentId}
        threadId={threadId}
        draftId={draftId}
        envLocked={false}
        effectiveEnvModeOverride="local"
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
      />
    </AppAtomRegistryProvider>,
  );

  const trigger = page.getByRole("combobox", { name: /Branch:/ });
  const searchInput = page.getByPlaceholder("Search refs...");

  await userEvent.click(trigger);
  await userEvent.type(searchInput, "login");
  await expect
    .element(page.getByRole("option", { name: /feature\/\s*login/ }))
    .toHaveAttribute("data-highlighted");
  await userEvent.keyboard("{Enter}");
  await expect.element(searchInput).not.toBeInTheDocument();

  await userEvent.click(trigger);
  await expect.element(searchInput).toHaveValue("");
  await expect.element(page.getByRole("option", { name: "develop", exact: true })).toBeVisible();

  await userEvent.type(searchInput, "feature/new-ref");
  await expect
    .element(page.getByRole("option", { name: 'Create new ref "feature/new-ref"' }))
    .toHaveAttribute("data-highlighted");
  await userEvent.keyboard("{Enter}");
  await expect.element(searchInput).not.toBeInTheDocument();

  await userEvent.click(trigger);
  await expect.element(searchInput).toHaveValue("");
  await expect.element(page.getByRole("option", { name: "develop", exact: true })).toBeVisible();
});
