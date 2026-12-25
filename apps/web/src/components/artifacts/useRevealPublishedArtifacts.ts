import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ArtifactChange } from "@t3tools/contracts/artifacts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { isRightPanelOpen, useRightPanelStore } from "~/rightPanelStore";
import { artifactEnvironment } from "~/state/artifacts";
import { useServerConfigs } from "~/state/entities";

import { isArtifactEditorOpen, showArtifact } from "./artifactPanel";

const NO_CHANGES = Atom.make(AsyncResult.initial<ArtifactChange, never>());

// A chat that reopens reads the stream's last change again, which it has already acted on.
const handled = new WeakSet<ArtifactChange>();
// How often the person had closed the panel when an artifact was last shown by itself.
const closesWhenShown = new Map<string, number>();

/**
 * Shows an artifact beside the chat as its agent publishes it. A new one always opens, unless the
 * person is editing one there. A revision of one they closed since stays closed. Its card in the
 * chat opens it either way.
 */
export function useRevealPublishedArtifacts(threadRef: ScopedThreadRef | null, enabled: boolean) {
  const view = useOwnerWindow();
  const environmentId = threadRef?.environmentId ?? null;
  const supported =
    useServerConfigs().get(environmentId ?? ("" as never))?.environment.capabilities.artifacts ===
    true;
  const result = useAtomValue(
    supported && environmentId !== null
      ? artifactEnvironment.changes({ environmentId, input: {} })
      : NO_CHANGES,
  );
  const change = AsyncResult.getOrElse(result, () => null);
  const threadId = threadRef?.threadId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the panel when the server says this thread published an artifact
  useEffect(() => {
    if (change === null || threadRef === null || change.threadId !== threadId) return;
    if (handled.has(change)) return;
    handled.add(change);
    if (change.kind !== "published" || !enabled || isArtifactEditorOpen(view)) return;
    const panels = useRightPanelStore.getState();
    const closes = panels.closeRevisionByThreadKey[scopedThreadKey(threadRef)] ?? 0;
    const key = `${threadRef.environmentId}:${change.artifactId}`;
    const shownAt = closesWhenShown.get(key);
    showArtifact(threadRef, change.artifactId);
    // Hiding the whole panel does not count as closing a tab of it.
    if (shownAt !== undefined && (closes > shownAt || !isRightPanelOpen(threadRef))) return;
    closesWhenShown.set(key, closes);
    panels.revealDesign(threadRef);
  }, [change, enabled, threadId, threadRef, view]);
}
