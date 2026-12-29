import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createComposerDraftAtoms,
  type ComposerDraftSync,
  startComposerDraftSync,
} from "@t3tools/client-runtime/state/composer-draft-sync";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerNewChat } from "@t3tools/contracts/composerDraft";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { AppState } from "react-native";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { isNewTaskDraftOpen } from "../features/threads/new-task-flow-state";
import { writeFileAtomically } from "../lib/atomic-file";
import { appAtomRegistry } from "./atom-registry";
import { isNewTaskDraftKey, newTaskDraftId, newTaskDraftKey } from "./new-task-draft-key";
import { isQueuedEditDraftKey } from "./queued-edit-draft-key";
import {
  clearComposerDraft,
  type ComposerDraft,
  composerDraftsAtom,
  flushComposerDrafts,
  replaceComposerDraftText,
  retargetNewTaskDraft,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

let sync: ComposerDraftSync | undefined;
let writes: Promise<void> = Promise.resolve();

/** Null for a draft that holds more than text, or a new task on a checkout made on this device. */
function syncedText({ attachments, context, text, workspaceSelection }: ComposerDraft) {
  return attachments.length > 0 ||
    context?.records.length ||
    workspaceSelection?.pullRequestReference !== undefined ||
    (workspaceSelection?.worktreePath ?? null) !== null
    ? null
    : text;
}

const newTasksOf = (drafts: Readonly<Record<string, ComposerDraft>>) =>
  Object.entries(drafts).flatMap(([key, draft]) =>
    isNewTaskDraftKey(key) && draft.project
      ? [
          {
            key: scopedThreadKey({
              environmentId: draft.project.environmentId,
              threadId: ThreadId.make(newTaskDraftId(key)),
            }),
            draft,
            projectId: draft.project.projectId,
          },
        ]
      : [],
  );

const draftTextsAtom = Atom.map(
  composerDraftsAtom,
  (drafts): Readonly<Record<string, string | null>> =>
    Object.fromEntries([
      ...newTasksOf(drafts).map(({ key, draft }) => [key, syncedText(draft)] as const),
      ...Object.entries(drafts).flatMap(([key, draft]) =>
        isNewTaskDraftKey(key) || isQueuedEditDraftKey(key)
          ? []
          : [[key, syncedText(draft)] as const],
      ),
    ]),
);

const newChatsAtom = Atom.map(
  composerDraftsAtom,
  (drafts): Readonly<Record<string, ComposerNewChat>> =>
    Object.fromEntries(
      newTasksOf(drafts).map(({ key, draft, projectId }) => {
        const { group, interactionMode, modelSelection, runtimeMode, workspaceSelection } = draft;
        const newChat: ComposerNewChat = {
          projectId,
          ...(modelSelection ? { modelSelection } : {}),
          ...(runtimeMode ? { runtimeMode } : {}),
          ...(interactionMode ? { interactionMode } : {}),
          ...(workspaceSelection
            ? {
                workspace: {
                  mode: workspaceSelection.mode,
                  // A local task follows the checkout, so its branch is not a choice.
                  baseBranch:
                    workspaceSelection.mode === "worktree" ? workspaceSelection.branch : null,
                  ...(workspaceSelection.startFromOrigin === undefined
                    ? {}
                    : { startFromOrigin: workspaceSelection.startFromOrigin }),
                  ...(workspaceSelection.repositories
                    ? { repositories: workspaceSelection.repositories }
                    : {}),
                },
              }
            : {}),
          ...(group ? { group } : {}),
        };
        return [key, newChat] as const;
      }),
    ),
);

function applySyncedDraft(thread: ScopedThreadRef, text: string, newChat?: ComposerNewChat): void {
  const newTaskKey = newTaskDraftKey(thread.threadId);
  const newTask = appAtomRegistry.get(composerDraftsAtom)[newTaskKey];
  if (newChat && text !== "") {
    const project = { environmentId: thread.environmentId, projectId: newChat.projectId };
    if (newTask) {
      retargetNewTaskDraft(newTaskKey, project);
    } else {
      const { projectId: _projectId, workspace, ...settings } = newChat;
      updateComposerDraftSettings(newTaskKey, {
        ...settings,
        project: { ...project, createdAt: new Date().toISOString() },
        ...(workspace
          ? {
              workspaceSelection: {
                mode: workspace.mode,
                branch: workspace.baseBranch,
                worktreePath: null,
                ...(workspace.startFromOrigin === undefined
                  ? {}
                  : { startFromOrigin: workspace.startFromOrigin }),
                ...(workspace.repositories ? { repositories: workspace.repositories } : {}),
                ...(workspace.mode === "local" ? { followsCurrentCheckout: true } : {}),
              },
            }
          : {}),
      });
    }
    replaceComposerDraftText(newTaskKey, text);
    return;
  }
  if (newTask) {
    // Sent or discarded elsewhere. An open composer keeps its draft, emptied, to type in.
    if (isNewTaskDraftOpen(newTaskKey)) replaceComposerDraftText(newTaskKey, "");
    else clearComposerDraft(newTaskKey);
    if (text === "") return;
  }
  replaceComposerDraftText(scopedThreadKey(thread), text);
}

async function syncFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "composer-draft-sync.json");
}

/** Keeps unsent text in step with the user's other devices; see `startComposerDraftSync`. */
export function installComposerDraftSync(): () => void {
  const started = startComposerDraftSync({
    registry: appAtomRegistry,
    atoms: createComposerDraftAtoms(connectionAtomRuntime),
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    draftsAtom: draftTextsAtom,
    newChatsAtom,
    apply: applySyncedDraft,
    load: async () => {
      await waitForComposerDraftsLoaded();
      const file = await syncFile();
      return file.exists ? file.text().catch(() => null) : null;
    },
    save: (saved) => {
      // A failed write leaves the last one, which the next connection reconciles from.
      writes = writes
        .then(flushComposerDrafts)
        .then(async () => writeFileAtomically(await syncFile(), saved))
        .catch(() => undefined);
    },
  });
  sync = started;
  const appState = AppState.addEventListener("change", (state) => {
    if (state !== "active") started.flush();
  });
  return () => {
    appState.remove();
    started.dispose();
  };
}

/**
 * Call before these environments' drafts leave the device, so the server keeps its copies.
 * Returns how to resume if they stay.
 */
export function releaseComposerDraftSync(environmentIds: Iterable<EnvironmentId>): () => void {
  return sync?.release(environmentIds) ?? (() => {});
}
