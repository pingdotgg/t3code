import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ScopedProjectRef,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { readProject } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

/**
 * The model a new thread in the project starts with over the sticky one: the configured default,
 * or its usage-limit fallback. Null leaves the sticky model.
 */
export function resolveSeededModelSelection(
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
): ModelSelection | null {
  const project =
    projectId === null ? null : readProject(scopeProjectRef(environmentId, projectId));
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  const providers = readEnvironmentProviders(environmentId) ?? [];
  const defaultSelection = settings
    ? resolveProjectSettings(settings, projectId, project ?? undefined).settings
        .defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection:
      defaultSelection ??
      (useComposerDraftStore.getState().stickyActiveProvider !== null || !settings
        ? null
        : resolveProjectDefaultProviderModelSelection(providers, settings, projectId)),
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    providers,
    ...(settings ? { settings } : {}),
    projectId,
    now: Date.now(),
  });
  return resolution.fallback ? resolution.selection : defaultSelection;
}

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const selection = resolveSeededModelSelection(projectRef.environmentId, projectRef.projectId);
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
}
