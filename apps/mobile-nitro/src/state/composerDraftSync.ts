import {
  createComposerDraftAtoms,
  startComposerDraftSync,
} from "@t3tools/client-runtime/state/composer-draft-sync";
import type { ComposerNewChat } from "@t3tools/contracts/composerDraft";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import { draftAttachmentKeysAtom } from "./composerAttachments.ts";
import {
  composerDraftsAtom,
  composerDraftTextsAtom,
  flushComposerDrafts,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import { appAtomRegistry } from "./registry.ts";
import { reviewCommentThreadKeysAtom, waitForReviewCommentsLoaded } from "./reviewComments.ts";

const SYNC_FILE = "composer-draft-sync.json";

const draftsAtom = Atom.make((get): Readonly<Record<string, string | null>> => {
  const drafts = { ...get(composerDraftTextsAtom) };
  for (const key of [...get(draftAttachmentKeysAtom), ...get(reviewCommentThreadKeysAtom)]) {
    drafts[key] = null;
  }
  return drafts;
});

const newChatsAtom = Atom.map(
  composerDraftsAtom,
  (drafts): Readonly<Record<string, ComposerNewChat>> =>
    Object.fromEntries(
      Object.entries(drafts).flatMap(([key, { newChat, newChatPicks }]) => {
        if (!newChat) return [];
        const synced: ComposerNewChat = {
          projectId: newChat.projectId,
          ...(newChatPicks?.modelSelection ? { modelSelection: newChatPicks.modelSelection } : {}),
          ...(newChatPicks?.runtimeMode ? { runtimeMode: newChatPicks.runtimeMode } : {}),
          ...(newChat.workspaceMode === null
            ? {}
            : {
                workspace: {
                  mode: newChat.workspaceMode,
                  // A local chat follows the checkout, so its branch is not a choice.
                  baseBranch: newChat.workspaceMode === "worktree" ? newChat.baseBranch : null,
                  ...(newChat.startFromOrigin === null
                    ? {}
                    : { startFromOrigin: newChat.startFromOrigin }),
                  ...(newChat.repositories === null ? {} : { repositories: newChat.repositories }),
                },
              }),
          ...(newChat.group ? { group: newChat.group } : {}),
          ...(newChat.interactionMode ? { interactionMode: newChat.interactionMode } : {}),
        };
        return [[key, synced] as const];
      }),
    ),
);

/** Keeps unsent text in step with the user's other devices; see `startComposerDraftSync`. */
export function installComposerDraftSync(
  /** Shows the text in the thread's composer if it is open, else saves it as the draft. */
  apply: (thread: ScopedThreadRef, text: string, newChat?: ComposerNewChat) => void,
): () => void {
  let writes: Promise<void> = Promise.resolve();
  const sync = startComposerDraftSync({
    registry: appAtomRegistry,
    atoms: createComposerDraftAtoms(connectionAtomRuntime),
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    draftsAtom,
    newChatsAtom,
    apply,
    load: async () => {
      await Promise.all([waitForComposerDraftsLoaded(), waitForReviewCommentsLoaded()]);
      return t3Platform()
        .readDocumentFile(SYNC_FILE)
        .catch(() => null);
    },
    save: (saved) => {
      writes = writes
        .then(async () => {
          if (await flushComposerDrafts()) await t3Platform().writeDocumentFile(SYNC_FILE, saved);
        })
        .catch(() => undefined);
    },
  });
  const stopFlush = onAppStateChange((state) => {
    if (state !== "active") sync.flush();
  });
  return () => {
    stopFlush();
    sync.dispose();
  };
}
