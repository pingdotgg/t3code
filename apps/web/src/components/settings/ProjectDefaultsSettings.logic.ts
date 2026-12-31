import {
  describeModelSetting,
  modelProviderNote,
  type ModelSettingTarget,
  savedModelName,
} from "@t3tools/client-runtime/settings-models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { mSource } from "gt-react";

import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import type { MessageResolver } from "../../i18n/messages";

/** The name another selected environment has for a saved model the shown one does not list. */
export const unlistedModelName = (
  shown: ReadonlyArray<ServerProvider>,
  targets: ReadonlyArray<Pick<ModelSettingTarget, "providers">>,
  selection: Pick<ModelSelection, "instanceId" | "model"> | null,
): string | undefined =>
  selection === null || savedModelName([{ providers: shown }], selection) !== undefined
    ? undefined
    : savedModelName(targets, selection);

export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly providerNote: string | null;
  /** Why any selected environment cannot run the saved model, not only the shown one. */
  readonly note: string | null;
}

export function resolveDefaultModelSettingsPresentation(
  input: {
    readonly entries: ReadonlyArray<ProviderInstanceEntry>;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly projectId: ProjectId | null;
    readonly targets: ReadonlyArray<ModelSettingTarget>;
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
      note: null,
    };
  }

  const { note } = describeModelSetting(input.targets, "defaultModelSelection", resolve);
  const savedEntry = input.entries.find((entry) => entry.instanceId === saved.instanceId);
  const resolved = resolveDefaultProviderModelSelection(input.providers, saved);
  // Settings can turn a provider off before the server snapshot catches up, so check both.
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved?.instanceId !== saved.instanceId
  ) {
    const providerNote = modelProviderNote(
      savedEntry && { ...savedEntry, isAvailable: false },
      resolve,
    );
    return { selection: saved, providerNote, note: note ?? providerNote };
  }
  return {
    selection: resolveEffectiveDefaultModelSelection(input.settings, input.providers, resolved),
    providerNote: null,
    note,
  };
}
