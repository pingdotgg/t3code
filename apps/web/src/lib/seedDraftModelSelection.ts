import type { ScopedProjectRef } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  preferSoonerExpiringClaudeInstance,
  resolveNewThreadModelSelection,
} from "@t3tools/shared/usageLimits";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { readProject } from "../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../state/environments";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";

/** Gives a draft that moved project or machine the model a new thread there would start with. */
export function seedDraftModelSelection(draftId: DraftId, projectRef: ScopedProjectRef): void {
  const store = useComposerDraftStore.getState();
  if (hasExplicitComposerModelSelection(store.getComposerDraft(draftId))) return;
  store.applyStickyState(draftId);
  const project = readProject(projectRef);
  const settings = readEnvironment(projectRef.environmentId)?.serverConfig?.settings;
  const providers = readEnvironmentProviders(projectRef.environmentId) ?? [];
  const defaultSelection = settings
    ? resolveProjectSettings(settings, projectRef.projectId, project ?? undefined).settings
        .defaultModelSelection
    : (project?.defaultModelSelection ?? null);
  const stickyState = useComposerDraftStore.getState();
  const stickySelection = stickyState.stickyActiveProvider
    ? (stickyState.stickyModelSelectionByProvider[stickyState.stickyActiveProvider] ?? null)
    : null;
  const unconfiguredDefaultSelection =
    stickyState.stickyActiveProvider !== null || !settings
      ? null
      : resolveProjectDefaultProviderModelSelection(providers, settings, projectRef.projectId);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection: defaultSelection ?? unconfiguredDefaultSelection,
    fallbackSelection: settings?.fallbackModelSelection ?? null,
    providers,
    ...(settings ? { settings } : {}),
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  // Fork: without a project default, a Claude draft starts on the subscription that resets soonest.
  const selection =
    (resolution.fallback ? resolution.selection : defaultSelection) ??
    (settings
      ? preferSoonerExpiringClaudeInstance({
          selection: stickySelection ?? unconfiguredDefaultSelection,
          providers,
          settings,
          projectId: projectRef.projectId,
          now: Date.now(),
        })
      : null);
  if (selection) store.setModelSelection(draftId, selection, { replaceOptions: true });
}
