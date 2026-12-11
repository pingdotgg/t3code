import { buildTraitsTriggerDisplay } from "@t3tools/client-runtime/model-traits";
import type { EnvironmentId, ModelSelection, ServerProvider } from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  createModelSelection,
  getProviderOptionCurrentLabel,
  pickModelSelection,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";
import { useMessages } from "gt-react";

import { getCustomModelOptionsByInstance, selectsPlanAgent } from "~/modelSelection";
import type { ProviderInstanceEntry } from "~/providerInstances";
import { getProviderModelCapabilities } from "~/providerModels";
import { SpeedControl } from "./ComposerModelEffort";
import { ProviderModelPicker } from "./ProviderModelPicker";
import {
  getTraitsSectionVisibility,
  TraitsPicker,
  type TraitsSelectionInput,
} from "./TraitsPicker";

type MessageResolver = ReturnType<typeof useMessages>;

const driverOf = (providers: ReadonlyArray<ServerProvider>, selection: ModelSelection) =>
  providers.find((provider) => provider.instanceId === selection.instanceId)?.driver;

/** Saved reviewers keep one model per kind of provider, so a pick replaces that kind's last one. */
export function withCrossReviewer(
  saved: ReadonlyArray<ModelSelection>,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): ReadonlyArray<ModelSelection> {
  const driver = driverOf(providers, selection);
  return [...saved.filter((entry) => driverOf(providers, entry) !== driver), selection];
}

/** The effort and speed a reviewer runs with, when it was given its own. */
function traitsLabel(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  resolve: MessageResolver,
): string | null {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined || (selection.options?.length ?? 0) === 0) return null;
  const traits = getTraitsSectionVisibility({
    provider: provider.driver,
    models: provider.models,
    model: selection.model,
    modelOptions: selection.options,
    allowPromptInjectedEffort: false,
    includePlanAgent: selectsPlanAgent(selection.options),
    resolve,
  });
  if (!traits.hasAnyControls) return null;
  const { speedLabel } = buildTraitsTriggerDisplay(
    {
      descriptors: traits.descriptors,
      primarySelectDescriptorId: traits.primarySelectDescriptor?.id ?? null,
      ultrathinkPromptControlled: traits.ultrathinkPromptControlled,
      modelSelection: selection,
    },
    resolve,
  );
  const effort = getProviderOptionCurrentLabel(traits.primarySelectDescriptor, selection);
  const label = [effort, speedLabel].filter((part) => part != null).join(" · ");
  return label === "" ? null : label;
}

export function crossReviewerModelLabel(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  resolve: MessageResolver,
): string {
  const model = providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((candidate) => candidate.slug === selection.model);
  const traits = traitsLabel(providers, selection, resolve);
  return [model?.name ?? selection.model, traits].filter((part) => part !== null).join(" · ");
}

export function crossReviewerLabel(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  resolve: MessageResolver,
): string {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return `${provider?.displayName ?? selection.instanceId} · ${crossReviewerModelLabel(providers, selection, resolve)}`;
}

/** A reviewer's model, effort and speed, picked the way the composer picks them. */
export function CrossReviewerPicker({
  environmentId,
  selection,
  instanceEntries,
  providers,
  settings,
  disabled = false,
  triggerClassName,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly disabled?: boolean;
  readonly triggerClassName?: string;
  readonly onChange: (selection: ModelSelection) => void;
}) {
  const entry = instanceEntries.find((candidate) => candidate.instanceId === selection.instanceId);
  const includePlanAgent = selectsPlanAgent(selection.options);
  const traits =
    entry === undefined
      ? null
      : ({
          provider: entry.driverKind,
          instanceId: entry.instanceId,
          models: entry.models,
          model: selection.model,
          modelOptions:
            withImplicitFastModeDefault(
              getProviderModelCapabilities(
                entry.models,
                selection.model,
                entry.driverKind,
                includePlanAgent,
              ),
              selection.options,
            ) ?? [],
          allowPromptInjectedEffort: false,
          includePlanAgent,
          onModelOptionsChange: (options) =>
            onChange(createModelSelection(selection.instanceId, selection.model, options)),
        } satisfies TraitsSelectionInput);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <ProviderModelPicker
        environmentId={environmentId}
        activeInstanceId={selection.instanceId}
        model={selection.model}
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={getCustomModelOptionsByInstance(
          settings,
          providers,
          selection.instanceId,
          selection.model,
        )}
        isComposerOwned={false}
        disabled={disabled}
        {...(triggerClassName === undefined ? {} : { triggerClassName })}
        onInstanceModelChange={(instanceId, model) =>
          onChange(pickModelSelection(selection, instanceId, model))
        }
      />
      {traits === null ? null : (
        <>
          <TraitsPicker
            {...traits}
            omitSpeed
            disabled={disabled}
            {...(triggerClassName === undefined ? {} : { triggerClassName })}
          />
          <SpeedControl traits={traits} disabled={disabled} />
        </>
      )}
    </div>
  );
}
