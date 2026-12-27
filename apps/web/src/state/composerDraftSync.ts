import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createComposerDraftAtoms,
  startComposerDraftSync,
} from "@t3tools/client-runtime/state/composer-draft-sync";
import * as Atom from "effect/reactivity/Atom";

import {
  composerDraftHasNonPromptContent,
  flushComposerDrafts,
  useComposerDraftStore,
} from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const STORAGE_KEY = "t3code:composer-draft-sync:v1";

const readTexts = () => {
  const { draftsByThreadKey, draftThreadsByThreadKey } = useComposerDraftStore.getState();
  const texts: Record<string, string | null> = {};
  // A new thread still being created keeps its composer under the draft's own key.
  for (const { environmentId, threadId } of Object.values(draftThreadsByThreadKey)) {
    texts[scopedThreadKey(scopeThreadRef(environmentId, threadId))] = null;
  }
  for (const [key, draft] of Object.entries(draftsByThreadKey)) {
    texts[key] = composerDraftHasNonPromptContent(draft) ? null : draft.prompt;
  }
  return texts;
};

/** Keeps unsent text in step with the user's other devices; see `startComposerDraftSync`. */
export function startWebComposerDraftSync(): void {
  const draftsAtom = Atom.make(readTexts()).pipe(Atom.keepAlive);
  useComposerDraftStore.subscribe((state, previous) => {
    if (
      state.draftsByThreadKey === previous.draftsByThreadKey &&
      state.draftThreadsByThreadKey === previous.draftThreadsByThreadKey
    ) {
      return;
    }
    appAtomRegistry.set(draftsAtom, readTexts());
  });
  const sync = startComposerDraftSync({
    registry: appAtomRegistry,
    atoms: createComposerDraftAtoms(connectionAtomRuntime),
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    draftsAtom,
    apply: (thread, text) => useComposerDraftStore.getState().setPrompt(thread, text),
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
