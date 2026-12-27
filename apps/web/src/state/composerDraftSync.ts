import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createComposerDraftAtoms,
  startComposerDraftSync,
} from "@t3tools/client-runtime/state/composer-draft-sync";
import * as Atom from "effect/reactivity/Atom";

import {
  composerDraftHasNonPromptContent,
  flushComposerDrafts,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

const STORAGE_KEY = "t3code:composer-draft-sync:v1";

const readTexts = () =>
  Object.fromEntries(
    Object.entries(useComposerDraftStore.getState().draftsByThreadKey).map(([key, draft]) => [
      key,
      composerDraftHasNonPromptContent(draft) ? null : draft.prompt,
    ]),
  );

/** Keeps unsent text in step with the user's other devices; see `startComposerDraftSync`. */
export function startWebComposerDraftSync(): void {
  const draftsAtom = Atom.make(readTexts()).pipe(Atom.keepAlive);
  let drafts = useComposerDraftStore.getState().draftsByThreadKey;
  useComposerDraftStore.subscribe((state) => {
    if (state.draftsByThreadKey === drafts) return;
    drafts = state.draftsByThreadKey;
    appAtomRegistry.set(draftsAtom, readTexts());
  });
  const sync = startComposerDraftSync({
    registry: appAtomRegistry,
    atoms: createComposerDraftAtoms(connectionAtomRuntime),
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    draftsAtom,
    apply: (thread, text) => {
      const store = useComposerDraftStore.getState();
      // A new thread still being created keeps its composer under the draft's own key.
      if (resolveComposerDraftKey(store, thread) !== scopedThreadKey(thread)) return;
      store.setPrompt(thread, text);
    },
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
