import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ArtifactId } from "@t3tools/contracts/artifacts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

import { rightPanelHostRef, useRightPanelStore } from "~/rightPanelStore";

interface ArtifactPanelState {
  /** What each thread's Artifacts tab shows. Absent or null shows the thread's list. */
  readonly openByThread: Readonly<Record<string, ArtifactId | null>>;
  readonly show: (threadKey: string, artifactId: ArtifactId | null) => void;
}

const useArtifactPanelStore = create<ArtifactPanelState>()((set) => ({
  openByThread: {},
  show: (threadKey, artifactId) =>
    set((state) => ({ openByThread: { ...state.openByThread, [threadKey]: artifactId } })),
}));

/** Side chats show their panel tabs in the thread they sit beside. */
const panelKey = (threadRef: ScopedThreadRef) => scopedThreadKey(rightPanelHostRef(threadRef));

export const useOpenArtifactId = (threadRef: ScopedThreadRef) =>
  useArtifactPanelStore((state) => state.openByThread[panelKey(threadRef)] ?? null);

export function showArtifact(threadRef: ScopedThreadRef, artifactId: ArtifactId | null) {
  useArtifactPanelStore.getState().show(panelKey(threadRef), artifactId);
}

/** Whether someone is editing an artifact in this window. */
export const isArtifactEditorOpen = (view: Window) =>
  view.document.querySelector("[data-artifact-editor]") !== null;

/** For a click: opens the tab and takes keyboard focus along, as other panel tabs do. */
export function openArtifact(threadRef: ScopedThreadRef, artifactId: ArtifactId) {
  showArtifact(threadRef, artifactId);
  useRightPanelStore.getState().open(threadRef, "design");
}
