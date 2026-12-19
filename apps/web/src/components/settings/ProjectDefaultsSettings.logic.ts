import type { EnvironmentId, ModelSelection, ProjectId, ServerProvider } from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { mSource, msg } from "gt-react";

import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import type { MessageResolver } from "../../i18n/messages";

export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly providerNote: string | null;
}

export function resolveDefaultModelSettingsPresentation(
  input: {
    readonly entries: ReadonlyArray<ProviderInstanceEntry>;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly projectId: ProjectId | null;
  },
  resolve: MessageResolver = mSource,
): DefaultModelSettingsPresentation {
  const saved = input.settings.defaultModelSelection;
  if (saved === null) {
    const automatic = resolveProjectDefaultProviderModelSelection(
      input.providers,
      input.settings,
      input.projectId,
    );
    return {
      selection: automatic
        ? resolveEffectiveDefaultModelSelection(input.settings, input.providers, automatic)
        : null,
      providerNote: null,
    };
  }

  const savedEntry = input.entries.find((entry) => entry.instanceId === saved.instanceId);
  const resolved = resolveDefaultProviderModelSelection(input.providers, saved);
  // Settings can turn a provider off before the server snapshot catches up, so check both.
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved?.instanceId !== saved.instanceId
  ) {
    return { selection: saved, providerNote: providerNote(savedEntry, resolve) };
  }
  return {
    selection: resolveEffectiveDefaultModelSelection(input.settings, input.providers, resolved),
    providerNote: null,
  };
}

export function isDefaultDelegateInheritSelected(input: {
  readonly mixed: boolean;
  readonly defaultDelegateModelSelection: ModelSelection | null;
}): boolean {
  return !input.mixed && input.defaultDelegateModelSelection === null;
}

export function resolveDefaultDelegateModelSettingsPresentation(
  input: {
    readonly entries: ReadonlyArray<ProviderInstanceEntry>;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    /** False when targeting a linked environment whose providers are not loaded on this client. */
    readonly targetEnvironmentProvidersLoaded?: boolean;
  },
  resolve: MessageResolver = mSource,
): DefaultModelSettingsPresentation {
  const saved = input.settings.defaultDelegateModelSelection;
  if (saved === null) {
    return { selection: null, providerNote: null };
  }
  if (input.targetEnvironmentProvidersLoaded === false) {
    return { selection: saved, providerNote: null };
  }

  const savedEntry = input.entries.find((entry) => entry.instanceId === saved.instanceId);
  const resolved = resolveDefaultProviderModelSelection(input.providers, saved);
  // Settings can turn a provider off before the server snapshot catches up, so check both.
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved?.instanceId !== saved.instanceId
  ) {
    return { selection: saved, providerNote: providerNote(savedEntry, resolve) };
  }
  return {
    selection: saved,
    providerNote: null,
  };
}

interface DefaultDelegateEnvironmentPresentation {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly projectId: ProjectId | null;
  readonly note: string | null;
}

export function resolveDefaultDelegateEnvironmentPresentation(
  input: {
    readonly settings: UnifiedSettings;
    readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    readonly knownEnvironmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly linksLoaded: boolean;
  },
  resolve: MessageResolver = mSource,
): DefaultDelegateEnvironmentPresentation {
  const saved = input.settings.defaultDelegateEnvironment;
  if (saved === null) {
    return { environmentId: null, environmentLabel: null, projectId: null, note: null };
  }
  const environmentLabel =
    input.linkedEnvironments.get(saved.environmentId) ??
    input.knownEnvironmentLabels.get(saved.environmentId) ??
    saved.environmentId;
  const note =
    input.linksLoaded && !input.linkedEnvironments.has(saved.environmentId)
      ? resolve(
          msg(
            "This environment is not currently linked. Delegation will fall back to this environment.",
          ),
        )
      : null;
  return {
    environmentId: saved.environmentId,
    environmentLabel,
    projectId: saved.projectId ?? null,
    note,
  };
}

function providerNote(entry: ProviderInstanceEntry | undefined, resolve: MessageResolver): string {
  if (!entry) return resolve(msg("This provider is not available on this environment."));
  if (!entry.enabled) return resolve(msg`${{ provider: entry.displayName }} is turned off.`);
  return resolve(msg`${{ provider: entry.displayName }} is unavailable.`);
}
