import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentProjects } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { vcsEnvironment } from "~/state/vcs";
import { act, render } from "../../test/render";
import {
  BranchToolbarBranchSelector,
  type BranchToolbarBranchSelectorHandle,
} from "./BranchToolbarBranchSelector";
import { useChatShortcuts } from "./chat/useChatShortcuts";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./ui/menu";

const shortcutContext = {
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
};

const ctrlShiftG = {
  command: "composer.branch" as const,
  shortcut: {
    key: "g",
    metaKey: false,
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    modKey: false,
  },
};

it("closes an open menu when the branch picker shortcut opens and keeps an open picker intact", async () => {
  const environmentId = EnvironmentId.make("branch-shortcut-popup-env");
  const projectId = ProjectId.make("branch-shortcut-popup-project");
  const threadId = ThreadId.make("branch-shortcut-popup-thread");
  const draftId = DraftId.make("branch-shortcut-popup-draft");
  const cwd = "/repo";
  const projectRef = scopeProjectRef(environmentId, projectId);
  const threadRef = scopeThreadRef(environmentId, threadId);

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
  const loadedRefs = AsyncResult.success({
    refs: [
      { name: "main", current: true, isDefault: true, worktreePath: null },
      { name: "feature/demo", current: false, isDefault: false, worktreePath: null },
    ],
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: 2,
  });
  const refsAtom = Atom.make<typeof loadedRefs | AsyncResult.Initial<never, never>>(
    AsyncResult.initial(true),
  );

  using _session = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockReturnValue(sessionAtom as never);
  using _project = vi
    .spyOn(environmentProjects, "projectAtom")
    .mockReturnValue(projectAtom as never);
  using _status = vi.spyOn(vcsEnvironment, "status").mockReturnValue(statusAtom as never);
  using _listRefs = vi.spyOn(vcsEnvironment, "listRefs").mockReturnValue(refsAtom as never);
  using _refresh = vi
    .spyOn(vcsEnvironment.refreshLocalStatusForPicker, "run")
    .mockReturnValue(Effect.void as never);

  function MenuAndBranchPicker() {
    const branchSelectorRef = useRef<BranchToolbarBranchSelectorHandle>(null);
    useChatShortcuts({
      enabled: true,
      keybindings: [ctrlShiftG],
      scriptKeybindings: [],
      getShortcutContext: () => shortcutContext,
      threadFindActive: false,
      composerRef: { current: null },
      branchToolbarRef: {
        current: {
          openBranchPicker: () => branchSelectorRef.current?.open(),
          usePreviousWorktree: () => {},
        },
      },
      closeThreadFind: () => {},
      commands: {},
      fallback: () => undefined,
    });

    return (
      <AppAtomRegistryProvider>
        <Menu>
          <MenuTrigger>Actions</MenuTrigger>
          <MenuPopup>
            <MenuItem>Rename</MenuItem>
          </MenuPopup>
        </Menu>
        <BranchToolbarBranchSelector
          ref={branchSelectorRef}
          environmentId={environmentId}
          threadId={threadId}
          draftId={draftId}
          envLocked={false}
          effectiveEnvModeOverride="local"
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
        />
      </AppAtomRegistryProvider>
    );
  }

  await using screen = await render(<MenuAndBranchPicker />);
  await userEvent.click(screen.getByRole("button", { name: "Actions" }));
  const item = page.getByRole("menuitem", { name: "Rename" });
  const searchInput = page.getByPlaceholder("Search refs...");
  await expect.element(item).toBeVisible();

  await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
  await expect.element(item).toBeVisible();
  await expect.element(searchInput).not.toBeInTheDocument();

  await act(() => {
    appAtomRegistry.set(refsAtom, loadedRefs);
  });
  await expect.element(page.getByRole("combobox", { name: /Branch:/ })).toBeEnabled();

  await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
  await expect.element(item).not.toBeInTheDocument();
  await expect.element(searchInput).toHaveFocus();

  await userEvent.type(searchInput, "feat");
  await userEvent.keyboard("{Control>}{Shift>}G{/Shift}{/Control}");
  await expect.element(searchInput).toHaveFocus();
  await expect.element(searchInput).toHaveValue("feat");
});

it("shows no branch once the local checkout's HEAD is detached", async () => {
  const environmentId = EnvironmentId.make("branch-detached-env");
  const projectId = ProjectId.make("branch-detached-project");
  const threadId = ThreadId.make("branch-detached-thread");
  const draftId = DraftId.make("branch-detached-draft");
  const projectRef = scopeProjectRef(environmentId, projectId);
  const threadRef = scopeThreadRef(environmentId, threadId);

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
    workspaceRoot: "/repo",
    scripts: [],
  });
  const statusAtom = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  const refsAtom = Atom.make(
    AsyncResult.success({
      refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 1,
    }),
  );

  using _session = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockReturnValue(sessionAtom as never);
  using _project = vi
    .spyOn(environmentProjects, "projectAtom")
    .mockReturnValue(projectAtom as never);
  using _status = vi.spyOn(vcsEnvironment, "status").mockReturnValue(statusAtom as never);
  using _listRefs = vi.spyOn(vcsEnvironment, "listRefs").mockReturnValue(refsAtom as never);
  using _refresh = vi
    .spyOn(vcsEnvironment.refreshLocalStatusForPicker, "run")
    .mockReturnValue(Effect.void as never);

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

  const branchPicker = page.getByRole("combobox", { name: /^Branch:/ });
  await expect.element(branchPicker).toBeVisible();
  expect(branchPicker.element().getAttribute("aria-label")).toBe("Branch: Select ref");
  await expect.element(branchPicker).toHaveTextContent("Select ref");
});
