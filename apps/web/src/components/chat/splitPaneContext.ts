import { createContext } from "react";

import type { ComposerHandleRef } from "../../composerHandleContext";
import type { useThreadFindStore } from "./threadFindStore";
import type { DraftId } from "../../composerDraftStore";

export const SplitPaneContext = createContext<{
  active: boolean;
  activate: () => void;
  findStore: typeof useThreadFindStore;
  canOpenPane: boolean;
  globalComposerRef: ComposerHandleRef | null;
  openDraft: (draftId: DraftId) => void;
} | null>(null);
