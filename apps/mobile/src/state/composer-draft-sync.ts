import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createComposerDraftAtoms,
  type ComposerDraftSync,
  startComposerDraftSync,
} from "@t3tools/client-runtime/state/composer-draft-sync";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AppState } from "react-native";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { writeFileAtomically } from "../lib/atomic-file";
import { appAtomRegistry } from "./atom-registry";
import {
  composerDraftTextsAtom,
  flushComposerDrafts,
  replaceComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";

let sync: ComposerDraftSync | undefined;
let writes: Promise<void> = Promise.resolve();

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
    draftsAtom: composerDraftTextsAtom,
    apply: (thread, text) => replaceComposerDraftText(scopedThreadKey(thread), text),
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
