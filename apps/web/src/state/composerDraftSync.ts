import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  createComposerDraftAtoms,
  startComposerDraftSync,
} from "@t3tools/client-runtime/state/composer-draft-sync";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { ComposerNewChat } from "@t3tools/contracts/composerDraft";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Atom from "effect/reactivity/Atom";

import {
  type ComposerThreadDraftState,
  composerDraftHasNonPromptContent,
  DraftId,
  type DraftSessionState,
  flushComposerDrafts,
  useComposerDraftStore,
} from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { getClientSettings } from "../hooks/useSettings";
import { trackPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import { retargetDraftWorkspace } from "../lib/retargetDraftWorkspace";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject } from "./entities";
import { readEnvironment } from "./environments";

const STORAGE_KEY = "t3code:composer-draft-sync:v1";

const textOf = (draft: ComposerThreadDraftState | undefined) =>
  composerDraftHasNonPromptContent(draft) ? null : (draft?.prompt ?? "");

function newChatOf(
  session: DraftSessionState,
  draft: ComposerThreadDraftState | undefined,
): ComposerNewChat {
  const modelSelection = draft?.activeProvider
    ? draft.modelSelectionByProvider[draft.activeProvider]
    : undefined;
  const interactionMode = draft?.interactionMode ?? session.interactionMode;
  return {
    projectId: session.projectId,
    ...(modelSelection ? { modelSelection } : {}),
    runtimeMode: draft?.runtimeMode ?? session.runtimeMode,
    ...(interactionMode === DEFAULT_PROVIDER_INTERACTION_MODE ? {} : { interactionMode }),
    ...(session.workspaceExplicit
      ? {
          workspace: {
            mode: session.envMode,
            // A local chat follows the checkout, so its branch is not a choice.
            baseBranch: session.envMode === "worktree" ? session.branch : null,
            startFromOrigin: session.startFromOrigin,
            ...(session.worktreeRepositories ? { repositories: session.worktreeRepositories } : {}),
          },
        }
      : {}),
    ...(session.group ? { group: session.group } : {}),
  };
}

const readDrafts = () => {
  const { draftsByThreadKey, draftThreadsByThreadKey } = useComposerDraftStore.getState();
  const texts: Record<string, string | null> = {};
  const newChats: Record<string, ComposerNewChat> = {};
  for (const [draftId, session] of Object.entries(draftThreadsByThreadKey)) {
    const key = scopedThreadKey(scopeThreadRef(session.environmentId, session.threadId));
    const draft = draftsByThreadKey[draftId];
    // A chat on a worktree or pull request already checked out here stays here, and so does one
    // whose thread is still being created.
    if (session.promotedTo || session.worktreePath !== null || session.checkoutPullRequest) {
      texts[key] = null;
    } else {
      texts[key] = textOf(draft);
      newChats[key] = newChatOf(session, draft);
    }
  }
  for (const [key, draft] of Object.entries(draftsByThreadKey)) texts[key] = textOf(draft);
  return { texts, newChats };
};

/** Lists a chat started on another device, with its settings, among the unsent drafts. */
function addNewChat({ environmentId, threadId }: ScopedThreadRef, newChat: ComposerNewChat) {
  const projectRef = scopeProjectRef(environmentId, newChat.projectId);
  const project = readProject(projectRef);
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  // The same id in every tab, so two tabs adding this chat add it once.
  const draftId = DraftId.make(threadId);
  const { workspace } = newChat;
  const session: DraftSessionState = {
    threadId,
    environmentId,
    projectId: newChat.projectId,
    logicalProjectKey: project
      ? deriveLogicalProjectKeyFromSettings(
          project,
          selectProjectGroupingSettings(getClientSettings()),
        )
      : scopedProjectKey(projectRef),
    environmentSelection: "manual",
    createdAt: new Date().toISOString(),
    // Before the project's default is known, ask rather than grant more than it allows.
    runtimeMode:
      newChat.runtimeMode ??
      (settings
        ? resolveProjectSettings(settings, newChat.projectId, project).settings.defaultRuntimeMode
        : "approval-required"),
    interactionMode: newChat.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: workspace?.baseBranch ?? null,
    worktreePath: null,
    envMode: workspace?.mode ?? "local",
    startFromOrigin: workspace?.startFromOrigin ?? false,
    ...(workspace ? { workspaceExplicit: true as const } : {}),
    ...(workspace?.repositories ? { worktreeRepositories: workspace.repositories } : {}),
    ...(newChat.group ? { group: newChat.group } : {}),
  };
  useComposerDraftStore.setState((state) => ({
    draftThreadsByThreadKey: { ...state.draftThreadsByThreadKey, [draftId]: session },
  }));
  if (newChat.modelSelection) {
    useComposerDraftStore
      .getState()
      .setModelSelection(draftId, newChat.modelSelection, { explicit: true, replaceOptions: true });
  }
  if (!workspace) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((resolved) => ({
        ...current,
        ...resolved,
      })),
    );
  }
}

function applySyncedDraft(thread: ScopedThreadRef, text: string, newChat?: ComposerNewChat) {
  const store = useComposerDraftStore.getState();
  const draftId = store.getDraftIdByRef(thread);
  if (newChat && draftId === null) addNewChat(thread, newChat);
  store.setPrompt(thread, text);
  if (!newChat || draftId === null) return;
  if (store.getDraftSession(draftId)?.projectId === newChat.projectId) return;
  const projectRef = scopeProjectRef(thread.environmentId, newChat.projectId);
  const project = readProject(projectRef);
  // Drafts can arrive before the projects do.
  if (!project || !moveDraftToProject(draftId, project)) {
    store.setDraftThreadContext(draftId, { projectRef });
  }
}

/** Keeps unsent text in step with the user's other devices; see `startComposerDraftSync`. */
export function startWebComposerDraftSync(): void {
  const initial = readDrafts();
  const draftsAtom = Atom.make(initial.texts).pipe(Atom.keepAlive);
  const newChatsAtom = Atom.make(initial.newChats).pipe(Atom.keepAlive);
  useComposerDraftStore.subscribe((state, previous) => {
    if (
      state.draftsByThreadKey === previous.draftsByThreadKey &&
      state.draftThreadsByThreadKey === previous.draftThreadsByThreadKey
    ) {
      return;
    }
    const { texts, newChats } = readDrafts();
    appAtomRegistry.set(draftsAtom, texts);
    appAtomRegistry.set(newChatsAtom, newChats);
  });
  const sync = startComposerDraftSync({
    registry: appAtomRegistry,
    atoms: createComposerDraftAtoms(connectionAtomRuntime),
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    draftsAtom,
    newChatsAtom,
    apply: applySyncedDraft,
    load: async () => {
      try {
        return window.localStorage.getItem(STORAGE_KEY);
      } catch {
        return null;
      }
    },
    save: (saved) => {
      try {
        if (flushComposerDrafts()) window.localStorage.setItem(STORAGE_KEY, saved);
      } catch {
        // Without it, a restart treats this device's drafts as never synced.
      }
    },
  });
  window.addEventListener("pagehide", sync.flush);
}
