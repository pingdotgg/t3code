import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ServerProvider, SessionTemplate } from "@t3tools/contracts";

import {
  useComposerDraftStore,
  type ComposerThreadDraftState,
  type DraftId,
  type DraftSessionState,
} from "../composerDraftStore";
import { resolveSelectableProviderInstance } from "../providerInstances";
import { draftModelSelectionApplies, threadHasStarted } from "./chatThreadActions";

/** The session's composer picks as a template stores them; null when the session has no model yet. */
export function captureSessionTemplateSettings(input: {
  thread: EnvironmentThreadShell | null;
  draftSession: DraftSessionState | null;
  composer: ComposerThreadDraftState | null;
}): Omit<SessionTemplate, "id" | "name"> | null {
  const { thread, draftSession, composer } = input;
  const composerSelection =
    composer?.activeProvider && draftModelSelectionApplies(composer, threadHasStarted(thread))
      ? composer.modelSelectionByProvider[composer.activeProvider]
      : undefined;
  const modelSelection = composerSelection ?? thread?.modelSelection;
  const runtimeMode = composer?.runtimeMode ?? thread?.runtimeMode ?? draftSession?.runtimeMode;
  const interactionMode =
    composer?.interactionMode ?? thread?.interactionMode ?? draftSession?.interactionMode;
  if (!modelSelection || !runtimeMode || !interactionMode) return null;
  const envMode = thread
    ? thread.worktreePath === null
      ? "local"
      : "worktree"
    : (draftSession?.envMode ?? "local");
  return { modelSelection, runtimeMode, interactionMode, envMode };
}

/** A template's model whose provider is gone is skipped, so the draft keeps its normal default. */
export function applySessionTemplate(
  draftId: DraftId,
  template: SessionTemplate,
  providers: ReadonlyArray<ServerProvider>,
) {
  const { setModelSelection, setRuntimeMode, setInteractionMode } =
    useComposerDraftStore.getState();
  const { instanceId } = template.modelSelection;
  if (resolveSelectableProviderInstance(providers, instanceId) === instanceId) {
    setModelSelection(draftId, template.modelSelection, { replaceOptions: true });
  }
  setRuntimeMode(draftId, template.runtimeMode);
  setInteractionMode(draftId, template.interactionMode);
}
