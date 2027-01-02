import {
  addPlacementEntry,
  addPlacementProfile,
  addPlacementProfileEntry,
  listablePlacementProfiles,
  movePlacementEntry,
  removePlacementEntry,
  removePlacementProfile,
  renamePlacementProfile,
  replacePlacementEntrySelection,
  setPlacementEntryEnabled,
  unifiedPlacementProfiles,
} from "@t3tools/client-runtime/state/placement-profiles";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isPlacementPick,
  isPlacementProfileEntry,
  PLACEMENT_INSTANCE_ID,
  type PlacementProfiles,
} from "@t3tools/contracts/placement";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { PlacementProfilesIcon } from "../Icons";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { PlacementRulesSettings } from "./PlacementRulesSettings";
import { SettingsGroup } from "./SettingsGroup";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useScopedSettingsWriteAllowed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const profileIcon = <PlacementProfilesIcon className="size-5 shrink-0" />;

export function PlacementProfilesSettingsPanel() {
  return (
    <SettingsPageContainer className="@container/profiles">
      <PlacementProfilesSettings />
      <PlacementRulesSettings />
    </SettingsPageContainer>
  );
}

/**
 * Placement profiles live in each environment's own settings and every server schedules its own
 * threads. In the All environments scope a save writes the whole inventory to each of them.
 */
function PlacementProfilesSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { target, targets, scope } = useSettingsScope();
  // Rows say why they are inert; the list's own add and delete controls only turn off.
  const readOnly =
    !useScopedSettingsWriteAllowed() || scope.kind === "project" || scope.kind === "checkout";
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["placementProfiles"]);
  const providersByEnvironment = useEnvironmentProviders();
  const environmentProviders =
    (target ? providersByEnvironment.get(target.environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  const placementProviders = targets.flatMap(({ environmentId }) =>
    (providersByEnvironment.get(environmentId) ?? EMPTY_SERVER_PROVIDERS).filter(
      ({ instanceId }) => instanceId === PLACEMENT_INSTANCE_ID,
    ),
  );
  // Offers the profiles of every selected environment, as the list shows them.
  const providers = [
    ...environmentProviders.filter(({ instanceId }) => instanceId !== PLACEMENT_INSTANCE_ID),
    ...placementProviders.slice(0, 1).map((provider) => ({
      ...provider,
      models: placementProviders
        .flatMap(({ models }) => models)
        .filter((model, index, all) => all.findIndex(({ slug }) => slug === model.slug) === index),
    })),
  ];
  const allEntries = providerInstanceEntriesFor(providers, settings, null);
  // The placement instance offers the profiles themselves; only adding to a list picks one.
  const entries = allEntries.filter((entry) => entry.instanceId !== PLACEMENT_INSTANCE_ID);
  const placementEntry = allEntries.find((entry) => entry.instanceId === PLACEMENT_INSTANCE_ID);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const profilesSetting = searchableSetting("placement-profiles");
  const profiles = unifiedPlacementProfiles(targets.map((entry) => entry.settings));
  const profileIds = Object.keys(profiles);
  const shownId = selectedId !== null && selectedId in profiles ? selectedId : profileIds[0];
  const shown = shownId === undefined ? undefined : profiles[shownId];
  const listable = shownId === undefined ? [] : listablePlacementProfiles(profiles, shownId);
  const addEntries =
    placementEntry === undefined || listable.length === 0
      ? entries
      : [
          ...entries,
          {
            ...placementEntry,
            models: placementEntry.models.filter((model) => listable.includes(model.slug)),
          },
        ];
  const saveProfiles = (placementProfiles: PlacementProfiles) =>
    updateSettings({ placementProfiles });
  const firstEntry = entries[0];
  const addProfile = () => {
    if (readOnly) return;
    const added = addPlacementProfile(profiles, gt({ context: "default name prefix" })`Profile`);
    saveProfiles(added.profiles);
    setSelectedId(added.id);
  };

  const accountPicker = (input: {
    readonly selection: ModelSelection | null;
    readonly label: string;
    readonly triggerLabel?: string;
    readonly instanceEntries?: typeof entries;
    readonly onPick: (selection: ModelSelection) => void;
  }) => {
    const instanceEntries = input.instanceEntries ?? entries;
    const picked =
      input.selection ?? (firstEntry ? { instanceId: firstEntry.instanceId, model: "" } : null);
    if (picked === null) return null;
    const entry = instanceEntries.find((candidate) => candidate.instanceId === picked.instanceId);
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <ProviderModelPicker
          environmentId={target?.environmentId ?? null}
          activeInstanceId={picked.instanceId}
          model={picked.model}
          lockedProvider={null}
          instanceEntries={instanceEntries}
          modelOptionsByInstance={
            new Map(
              [
                ...getCustomModelOptionsByInstance(
                  settings,
                  providers,
                  picked.instanceId,
                  picked.model,
                ),
              ].map(([instanceId, options]) => [
                instanceId,
                instanceId === PLACEMENT_INSTANCE_ID
                  ? options.filter((option) => listable.includes(option.slug))
                  : options,
              ]),
            )
          }
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          settingLabel={input.label}
          {...(input.triggerLabel === undefined ? {} : { triggerLabel: input.triggerLabel })}
          onInstanceModelChange={(instanceId, model) =>
            input.onPick(pickModelSelection(input.selection, instanceId, model))
          }
        />
        {input.selection !== null && entry ? (
          <TraitsPicker
            provider={entry.driverKind}
            models={entry.models}
            model={input.selection.model}
            modelOptions={input.selection.options ?? []}
            allowPromptInjectedEffort={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onModelOptionsChange={(options) =>
              input.onPick(
                createModelSelection(input.selection!.instanceId, input.selection!.model, options),
              )
            }
          />
        ) : null}
      </div>
    );
  };

  const addProfileLabel = gt`Add profile`;

  return (
    <SettingsSection
      id={profilesSetting.id}
      title={profilesSetting.title}
      variant="plain"
      description={
        mixed
          ? gt`The selected environments have different profiles. Saving replaces them all with the profiles shown here.`
          : gt`Threads in a profile run on its first account with usage left and move to the next one when it runs out. Each environment schedules its own threads.`
      }
      titleAction={
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={addProfileLabel}
              disabled={readOnly}
              onClick={addProfile}
            >
              <PlusIcon />
            </Button>
          }
          label={addProfileLabel}
        />
      }
    >
      <SettingsGroup
        divided={false}
        className="overflow-hidden @min-[48rem]/profiles:grid @min-[48rem]/profiles:min-h-80 @min-[48rem]/profiles:grid-cols-[17rem_minmax(0,1fr)]"
      >
        <div className="divide-y divide-border/50 border-b border-border/60 bg-muted/10 @min-[48rem]/profiles:border-r @min-[48rem]/profiles:border-b-0">
          {profileIds.map((id) => {
            const profile = profiles[id]!;
            const selected = id === shownId;
            const enabledCount = profile.entries.filter((entry) => entry.enabled).length;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={selected}
                onClick={() => setSelectedId(id)}
                className={cn(
                  "flex min-h-14 w-full cursor-pointer items-center gap-3 px-3 py-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4",
                  selected ? "bg-foreground/[0.06]" : "hover:bg-muted/25",
                )}
              >
                {profileIcon}
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                  {profile.label}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {enabledCount}/{profile.entries.length}
                </span>
              </button>
            );
          })}
          {readOnly ? null : (
            <button
              type="button"
              className="flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground sm:px-4"
              onClick={addProfile}
            >
              <PlusIcon className="size-4 shrink-0" />
              {addProfileLabel}
            </button>
          )}
        </div>

        <div data-profile-detail className="min-w-0">
          {shownId !== undefined && shown !== undefined ? (
            <div className="space-y-6 py-4">
              <SettingsSection
                title={shown.label}
                icon={profileIcon}
                headerAction={
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt`Delete profile ${{ profile: shown.label }}`}
                    disabled={readOnly}
                    onClick={() => saveProfiles(removePlacementProfile(profiles, shownId))}
                  >
                    <Trash2Icon />
                  </Button>
                }
              >
                <SettingsRow
                  serverScoped
                  settingKeys={["placementProfiles"]}
                  mixed={mixed}
                  title={gt`Profile name`}
                  description={gt`Pick a profile in the model picker, or pass it to a delegated task.`}
                  control={
                    <DraftInput
                      key={shownId}
                      size="sm"
                      className="min-w-0 flex-1 @min-[32rem]/settings-row:w-56"
                      aria-label={gt`Profile name`}
                      value={shown.label}
                      onCommit={(label) =>
                        saveProfiles(renamePlacementProfile(profiles, shownId, label))
                      }
                    />
                  }
                />
                <SettingsRow
                  serverScoped
                  settingKeys={["placementProfiles"]}
                  mixed={mixed}
                  title={gt`Providers`}
                  description={gt`Tried from the top. A profile in the list stands for its own providers at that place. Profiles cannot list each other in a loop.`}
                >
                  <ol className="-mx-3 mt-3 divide-y divide-border/50 border-t border-border/50 sm:-mx-4">
                    {shown.entries.map((entry, index) => {
                      const listed = isPlacementProfileEntry(entry)
                        ? profiles[entry.profile]
                        : undefined;
                      return (
                        <li
                          key={
                            isPlacementProfileEntry(entry)
                              ? `profile:${entry.profile}`
                              : `${entry.selection.instanceId}/${entry.selection.model}`
                          }
                          className={cn(
                            "flex flex-wrap items-center gap-2 px-3 py-2 sm:px-4",
                            !entry.enabled && "opacity-60",
                          )}
                        >
                          <span className="w-5 shrink-0 text-end text-xs text-muted-foreground tabular-nums">
                            {index + 1}
                          </span>
                          <div className="min-w-0 flex-1">
                            {isPlacementProfileEntry(entry) ? (
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={gt`Open profile ${{ profile: listed?.label ?? entry.profile }}`}
                                onClick={() => setSelectedId(entry.profile)}
                              >
                                <PlacementProfilesIcon />
                                {listed?.label ?? entry.profile}
                              </Button>
                            ) : (
                              accountPicker({
                                selection: entry.selection,
                                label: gt`Account ${{ position: index + 1 }}`,
                                onPick: (selection) =>
                                  saveProfiles(
                                    replacePlacementEntrySelection(
                                      profiles,
                                      shownId,
                                      index,
                                      selection,
                                    ),
                                  ),
                              })
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={gt`Move account ${{ position: index + 1 }} up`}
                              disabled={index === 0}
                              onClick={() =>
                                saveProfiles(movePlacementEntry(profiles, shownId, index, -1))
                              }
                            >
                              <ArrowUpIcon />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              aria-label={gt`Move account ${{ position: index + 1 }} down`}
                              disabled={index === shown.entries.length - 1}
                              onClick={() =>
                                saveProfiles(movePlacementEntry(profiles, shownId, index, 1))
                              }
                            >
                              <ArrowDownIcon />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost-destructive"
                              aria-label={gt`Remove account ${{ position: index + 1 }}`}
                              onClick={() =>
                                saveProfiles(removePlacementEntry(profiles, shownId, index))
                              }
                            >
                              <Trash2Icon />
                            </Button>
                          </div>
                          <Switch
                            aria-label={gt`Use account ${{ position: index + 1 }}`}
                            checked={entry.enabled}
                            onCheckedChange={(enabled) =>
                              saveProfiles(
                                setPlacementEntryEnabled(profiles, shownId, index, enabled),
                              )
                            }
                          />
                        </li>
                      );
                    })}
                    <li className="flex flex-wrap items-center gap-2 px-3 py-2 sm:px-4">
                      <PlusIcon className="size-5 shrink-0 p-0.5 text-muted-foreground" />
                      {accountPicker({
                        selection: null,
                        label: gt`Add a provider`,
                        triggerLabel: gt`Add a provider`,
                        instanceEntries: addEntries,
                        onPick: (selection) =>
                          saveProfiles(
                            isPlacementPick(selection)
                              ? addPlacementProfileEntry(profiles, shownId, selection.model)
                              : addPlacementEntry(profiles, shownId, selection),
                          ),
                      })}
                    </li>
                  </ol>
                </SettingsRow>
              </SettingsSection>
            </div>
          ) : (
            <Empty size="compact">
              <EmptyMedia variant="icon">
                <PlacementProfilesIcon />
              </EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>{gt`No profiles yet`}</EmptyTitle>
                <EmptyDescription>
                  {gt`Pick a profile in the model picker, or pass it to a delegated task.`}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </div>
      </SettingsGroup>
    </SettingsSection>
  );
}
