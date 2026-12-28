import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useGT } from "gt-react";

import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useSettingsScope } from "./SettingsScopeContext";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
} from "../../modelSelection";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { ModelEsque } from "../chat/providerIconUtils";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type SlotKey = "desktopControlActorModelSelection" | "desktopControlPlannerModelSelection";

type ModelOptions = ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;

function TandemModelRow(props: {
  readonly slotKey: SlotKey;
  readonly searchId: "tandem-actor-model" | "tandem-planner-model";
  readonly description: string;
  readonly ariaLabel: string;
  readonly savedErrorTitle: string;
  readonly emptyText: string | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly getOptions: (
    settings: UnifiedSettings,
    providers: ReadonlyArray<ServerProvider>,
    instanceId: ProviderInstanceId | null,
    model: string | null,
  ) => ModelOptions;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateScopedSettings();
  const { environment } = useSettingsScope();
  const mixed = useScopedSettingsMixed([props.slotKey]);
  const disabledReason = useScopedModelDisabledReason(props.slotKey, props.settings, props.entries);
  const stored: ModelSelection | null = props.settings[props.slotKey];
  const save = (selection: ModelSelection | null) => updateSettings({ [props.slotKey]: selection });

  const seed = props.entries.flatMap((entry) => {
    if (!entry.enabled || !entry.isAvailable) return [];
    const options = props
      .getOptions(props.settings, props.providers, null, null)
      .get(entry.instanceId);
    const option =
      options?.find((candidate) => candidate.isDefault && !candidate.isUnavailable) ??
      options?.find((candidate) => !candidate.isUnavailable);
    return option && disabledReason(entry.instanceId, option.slug) === null
      ? [createModelSelection(entry.instanceId, option.slug, [])]
      : [];
  })[0];
  const shown = stored ?? seed ?? null;
  const modelOptions = props.getOptions(
    props.settings,
    props.providers,
    shown?.instanceId ?? null,
    shown?.model ?? null,
  );
  const on = stored !== null;
  const canPick = (on || mixed) && shown !== null;
  const empty = props.emptyText !== null && !on && !mixed && seed === undefined;

  const reject = (reason: string) =>
    toastManager.add({ type: "error", title: props.savedErrorTitle, description: reason });

  return (
    <SettingsRow
      serverScoped
      settingKeys={[props.slotKey]}
      {...searchableSetting(props.searchId)}
      description={props.description}
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {empty ? <span className="text-sm text-muted-foreground">{props.emptyText}</span> : null}
          {canPick ? (
            <ProviderModelPicker
              environmentId={environment?.environmentId ?? null}
              activeInstanceId={shown.instanceId}
              model={shown.model}
              lockedProvider={null}
              instanceEntries={props.entries}
              modelOptionsByInstance={modelOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={props.ariaLabel}
              {...(mixed ? { triggerLabel: gt`Mixed` } : {})}
              getModelDisabledReason={disabledReason}
              onInstanceModelChange={(instanceId, model) => {
                const reason = disabledReason(instanceId, model);
                if (reason) return reject(reason);
                save(pickModelSelection(mixed ? null : shown, instanceId, model));
              }}
            />
          ) : null}
          <Switch
            mixed={mixed}
            checked={mixed ? false : on}
            disabled={!on && !mixed && seed === undefined}
            onCheckedChange={(checked) => {
              if (!checked) return save(null);
              if (seed === undefined) return;
              save(seed);
            }}
            aria-label={props.ariaLabel}
          />
        </div>
      }
    />
  );
}

export function TandemModelSettings() {
  const gt = useGT();
  const settings = useScopedSettings();
  const { environment, target } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const projectId = target?.projectId ?? null;
  const isGenerator = (instanceId: ProviderInstanceId) =>
    Object.hasOwn(settings.textGenerators, instanceId);

  // Coding agents start a CLI process per call, so only configured model APIs can act.
  const generatorTargets = useTextGenerationTargets({
    environmentId: environment?.environmentId ?? null,
    settings,
    providers: serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    projectId,
    selections: [settings.desktopControlActorModelSelection],
  });
  const actorProviders = generatorTargets.providers.filter((provider) =>
    isGenerator(provider.instanceId),
  );
  const actorEntries = generatorTargets.entries.filter((entry) => isGenerator(entry.instanceId));

  const plannerProviders = serverProviders.filter((provider) => !isGenerator(provider.instanceId));
  const plannerEntries = providerInstanceEntriesFor(plannerProviders, settings, projectId);

  return (
    <>
      <TandemModelRow
        slotKey="desktopControlActorModelSelection"
        searchId="tandem-actor-model"
        description={gt`A fast vision model that finds things on screen and clicks and types for your agents, so they send it screenshots instead of reading them. Screenshots also go to this model's provider. Pick a model API from Settings → Providers. Off keeps agents looking for themselves.`}
        ariaLabel={gt`Actor model`}
        savedErrorTitle={gt`Actor model not saved`}
        emptyText={gt`Add a model API in Settings → Providers to choose an actor model.`}
        entries={actorEntries}
        providers={actorProviders}
        settings={settings}
        getOptions={getTextGenerationModelOptionsByInstance}
      />
      <TandemModelRow
        slotKey="desktopControlPlannerModelSelection"
        searchId="tandem-planner-model"
        description={gt`The model that handles requests from the Tandem pill and decides what to do. Off uses your default model.`}
        ariaLabel={gt`Planner model`}
        savedErrorTitle={gt`Planner model not saved`}
        emptyText={null}
        entries={plannerEntries}
        providers={plannerProviders}
        settings={settings}
        getOptions={getCustomModelOptionsByInstance}
      />
    </>
  );
}
