import type { ModelSelection } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../modelSelection";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { DraftInput } from "../ui/draft-input";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** The model shows while Dreaming is off too, since turning it on sends conversations there. */
export function DreamingRows() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixedTime = useScopedSettingsMixed(["dreamingTimeOfDay"]);
  const mixedModel = useScopedSettingsMixed(["dreamingModelSelection"]);
  const { environment, connectedEnvironments, targets } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const serverProviders =
    (environmentId === null ? undefined : providersByEnvironment.get(environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const textGeneration = useTextGenerationTargets({
    environmentId,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [settings.dreamingModelSelection, settings.textGenerationModelSelection],
  });
  const usable = (selection: ModelSelection) =>
    textGeneration.entries.some(
      (entry) => entry.instanceId === selection.instanceId && entry.enabled && entry.isAvailable,
    );
  const resolve = (textGenerationModelSelection: ModelSelection) =>
    resolveAppModelSelectionState(
      { ...settings, textGenerationModelSelection },
      textGeneration.providers,
      textGeneration.entries,
    );
  // A saved choice shows as it is, usable or not: the server runs that one or none. Before a
  // choice, this is the model turning Dreaming on would save.
  const model = settings.dreamingModelSelection ?? resolve(settings.textGenerationModelSelection);
  const modelEntry = textGeneration.entries.find((entry) => entry.instanceId === model.instanceId);
  const modelDisabledReason = useScopedModelDisabledReason(settings, textGeneration.entries, true);
  const unsupported = connectedEnvironments.some(
    ({ serverConfig }) => serverConfig?.environment.capabilities.dreaming !== true,
  )
    ? gt`Update T3 Code on this server to use Dreaming.`
    : undefined;

  const reject = (title: string, description: string) =>
    toastManager.add({ type: "error", title, description });
  const setEnabled = (dreamingEnabled: boolean) => {
    if (
      !dreamingEnabled ||
      targets.every((target) => target.settings.dreamingModelSelection !== null)
    ) {
      updateSettings({ dreamingEnabled });
      return;
    }
    // One write goes to every selected environment, so it must not replace a model one has chosen.
    const reason =
      mixedModel || !usable(model)
        ? gt`Choose a model for Dreaming first.`
        : modelDisabledReason(model.instanceId, model.model);
    if (reason) reject(gt`Dreaming not turned on`, reason);
    else updateSettings({ dreamingEnabled, dreamingModelSelection: model });
  };

  return (
    <>
      <SettingsRow
        serverScoped
        {...setting("dreaming")}
        settingKeys={["dreamingEnabled"]}
        managed={unsupported}
        description={
          <T>
            Once a day, the model below reads that day's threads and saves what agents should know
            in new ones. This sends your threads to its provider and uses your quota there.{" "}
            <Link
              to="/learnings"
              search={environmentId === null ? {} : { env: environmentId }}
              className="underline underline-offset-2"
            >
              Open learnings
            </Link>
          </T>
        }
        control={
          <ScopedSwitch
            settingKeys={["dreamingEnabled"]}
            checked={settings.dreamingEnabled}
            onCheckedChange={(checked) => setEnabled(Boolean(checked))}
            aria-label={gt`Dreaming`}
          />
        }
      />
      <SettingsRow
        serverScoped
        {...setting("dreaming-model")}
        settingKeys={["dreamingModelSelection"]}
        managed={unsupported}
        description={gt`Reads your threads. Dreaming never switches to another provider: if this one can't run, the run fails and is tried again.`}
        status={
          mixedModel ? null : settings.dreamingEnabled &&
            settings.dreamingModelSelection === null ? (
            <span className="text-warning-foreground">
              <T>No model chosen. Dreaming can't run until you pick one.</T>
            </span>
          ) : settings.dreamingModelSelection !== null && !usable(model) ? (
            <span className="text-warning-foreground">
              <T>This model's provider isn't available, so Dreaming can't run.</T>
            </span>
          ) : null
        }
        control={
          connectedEnvironments.length === 0 ? null : textGeneration.entries.length === 0 ? (
            <span className="text-sm text-muted-foreground">
              <T>No text generation providers available.</T>
            </span>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={model.instanceId}
                model={model.model}
                lockedProvider={null}
                instanceEntries={textGeneration.entries}
                modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
                  settings,
                  textGeneration.providers,
                  model.instanceId,
                  model.model,
                )}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt`Dreaming model`}
                {...(mixedModel
                  ? { triggerLabel: gt`Mixed` }
                  : settings.dreamingEnabled && settings.dreamingModelSelection === null
                    ? { triggerLabel: gt`Choose model` }
                    : {})}
                getModelDisabledReason={modelDisabledReason}
                onInstanceModelChange={(instanceId, picked) => {
                  const reason = modelDisabledReason(instanceId, picked);
                  if (reason) {
                    reject(gt`Dreaming model not saved`, reason);
                    return;
                  }
                  updateSettings({
                    dreamingModelSelection: resolve(
                      pickModelSelection(mixedModel ? null : model, instanceId, picked),
                    ),
                  });
                }}
              />
              {modelEntry && !mixedModel ? (
                <TraitsPicker
                  provider={modelEntry.driverKind}
                  models={modelEntry.models}
                  model={model.model}
                  modelOptions={model.options ?? []}
                  allowPromptInjectedEffort={false}
                  includePlanAgent={selectsPlanAgent(model.options)}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    updateSettings({
                      dreamingModelSelection: createModelSelection(
                        model.instanceId,
                        model.model,
                        options,
                      ),
                    })
                  }
                />
              ) : null}
            </div>
          )
        }
      />
      {settings.dreamingEnabled ? (
        <SettingsRow
          serverScoped
          {...setting("dreaming-time")}
          settingKeys={["dreamingTimeOfDay"]}
          managed={unsupported}
          description={gt`In this server's local time. If the server is off then, the run starts when it is back.`}
          resetAction={
            mixedTime ||
            settings.dreamingTimeOfDay !== DEFAULT_UNIFIED_SETTINGS.dreamingTimeOfDay ? (
              <SettingResetButton
                ariaLabel={gt`Reset Dreaming time to default`}
                onClick={() =>
                  updateSettings({ dreamingTimeOfDay: DEFAULT_UNIFIED_SETTINGS.dreamingTimeOfDay })
                }
              />
            ) : null
          }
          control={
            <DraftInput
              nativeInput
              size="sm"
              type="time"
              required
              className="w-32"
              aria-label={gt`Dreaming time`}
              // The setting allows 9:30, which a time field reads as empty.
              value={mixedTime ? "" : settings.dreamingTimeOfDay.padStart(5, "0")}
              onCommit={(dreamingTimeOfDay) => {
                if (dreamingTimeOfDay !== "") updateSettings({ dreamingTimeOfDay });
              }}
            />
          }
        />
      ) : null}
    </>
  );
}
