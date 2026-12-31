import {
  describeModelSetting,
  modelProviderNote,
  type ModelSettingTarget,
  savedModelName,
} from "@t3tools/client-runtime/settings-models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ClientSettings, UnifiedSettings } from "@t3tools/contracts/settings";
import { mSource } from "gt-react";

import {
  defaultModelSelectionsAreMixed,
  resolveEffectiveDefaultModelSelection,
} from "../../modelSelection";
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

/**
 * What a picker shows for a model saved the same on every selected environment: that model, named
 * by an environment that lists it, where the shown one would run `resolved` in its place.
 */
export function savedModelShown(input: {
  /** The providers `resolved` was chosen from. */
  readonly shown: ReadonlyArray<ServerProvider>;
  readonly targets: ReadonlyArray<Pick<ModelSettingTarget, "providers">>;
  /** Null when nothing is saved or the targets differ. */
  readonly saved: ModelSelection | null;
  readonly resolved: ModelSelection;
}): {
  readonly selection: ModelSelection;
  readonly unlistedName: string | undefined;
  /** The shown environment cannot run the saved model, so its options are not offered. */
  readonly substituted: boolean;
} {
  const { saved, resolved, targets } = input;
  const kept = { selection: resolved, unlistedName: undefined, substituted: false };
  if (saved === null || targets.length < 2) return kept;
  if (
    resolved.instanceId === saved.instanceId &&
    (resolved.model === saved.model ||
      savedModelName([{ providers: input.shown }], saved) !== undefined)
  ) {
    return kept;
  }
  const unlistedName = savedModelName(targets, saved);
  return unlistedName === undefined ? kept : { selection: saved, unlistedName, substituted: true };
}

export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly providerNote: string | null;
  /** Why any selected environment cannot run the saved model, not only the shown one. */
  readonly note: string | null;
  /** The row reads Mixed: the saved values differ, or nothing is saved and the automatic models do. */
  readonly mixed: boolean;
  /** The environments would start different models, so one effort cannot be edited for all. */
  readonly effectiveMixed: boolean;
}

export function resolveDefaultModelSettingsPresentation(
  input: {
    readonly entries: ReadonlyArray<ProviderInstanceEntry>;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly projectId: ProjectId | null;
    readonly targets: ReadonlyArray<ModelSettingTarget>;
    readonly clientSettings: ClientSettings;
  },
  resolve: MessageResolver = mSource,
): DefaultModelSettingsPresentation {
  const saved = input.settings.defaultModelSelection;
  const effectiveMixed = defaultModelSelectionsAreMixed(
    input.clientSettings,
    input.targets.map((target) => ({ ...target, providers: target.providers ?? [] })),
  );
  const described = describeModelSetting(input.targets, "defaultModelSelection", resolve);
  // One model saved everywhere is shown as that model, even where an environment cannot run it.
  const mixed = effectiveMixed && described.selection === null;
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
      mixed,
      effectiveMixed,
    };
  }

  const { note } = described;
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
    return { selection: saved, providerNote, note: note ?? providerNote, mixed, effectiveMixed };
  }
  return {
    // Where the environments would start different models, the row shows the one saved on all.
    selection: effectiveMixed
      ? saved
      : resolveEffectiveDefaultModelSelection(input.settings, input.providers, resolved),
    providerNote: null,
    note,
    mixed,
    effectiveMixed,
  };
}
