import {
  type ModelSelection,
  PLACEMENT_INSTANCE_ID,
  type PlacementPolicy,
  type PlacementProfiles,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useGT } from "gt-react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  addPlacementEntry,
  addPlacementProfile,
  movePlacementEntry,
  PLACEMENT_ROLES,
  removePlacementEntry,
  removePlacementProfile,
  renamePlacementProfile,
  replacePlacementEntrySelection,
  setPlacementEntryEnabled,
  setRoleProfile,
} from "./PlacementProfilesSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const INHERIT = "__inherit__";

/**
 * Placement profiles live in each environment's own settings and every server schedules its own
 * threads. In the All environments scope a save writes the whole inventory to each of them.
 */
export function PlacementProfilesSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { target } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["placementProfiles", "placementPolicy"]);
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (target ? providersByEnvironment.get(target.environmentId) : undefined) ??
    EMPTY_SERVER_PROVIDERS;
  // A profile lists real accounts; the placement instance stands for the profiles themselves.
  const entries = providerInstanceEntriesFor(providers, settings, null).filter(
    (entry) => entry.instanceId !== PLACEMENT_INSTANCE_ID,
  );
  const [newLabel, setNewLabel] = useState("");
  const profilesSetting = searchableSetting("placement-profiles");
  const rolesSetting = searchableSetting("placement-role-profiles");
  const profiles = settings.placementProfiles;
  const policy = settings.placementPolicy;
  const profileIds = Object.keys(profiles);
  const saveProfiles = (placementProfiles: PlacementProfiles) =>
    updateSettings({ placementProfiles });
  const savePolicy = (placementPolicy: PlacementPolicy) => updateSettings({ placementPolicy });
  const firstEntry = entries[0];
  const addProfile = () => {
    if (newLabel.trim().length === 0) return;
    saveProfiles(addPlacementProfile(profiles, newLabel).profiles);
    setNewLabel("");
  };

  const accountPicker = (input: {
    readonly selection: ModelSelection | null;
    readonly label: string;
    readonly triggerLabel?: string;
    readonly onPick: (selection: ModelSelection) => void;
  }) => {
    const shown =
      input.selection ?? (firstEntry ? { instanceId: firstEntry.instanceId, model: "" } : null);
    if (shown === null) return null;
    const entry = entries.find((candidate) => candidate.instanceId === shown.instanceId);
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <ProviderModelPicker
          environmentId={target?.environmentId ?? null}
          activeInstanceId={shown.instanceId}
          model={shown.model}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={getCustomModelOptionsByInstance(
            settings,
            providers,
            shown.instanceId,
            shown.model,
          )}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          triggerAriaLabel={input.label}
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

  return (
    <>
      <SettingsSection
        id={profilesSetting.id}
        title={profilesSetting.title}
        description={gt`Threads in a profile run on its first account with usage left and move to the next one when it runs out. Each environment schedules its own threads.`}
      >
        {profileIds.map((id) => {
          const profile = profiles[id]!;
          return (
            <SettingsRow
              key={id}
              serverScoped
              settingKeys={["placementProfiles"]}
              title={
                <Input
                  key={`${id}:${profile.label}`}
                  size="sm"
                  className="max-w-56"
                  aria-label={gt`Profile name`}
                  defaultValue={profile.label}
                  onBlur={(event) => {
                    if (event.target.value.trim() !== profile.label) {
                      saveProfiles(renamePlacementProfile(profiles, id, event.target.value));
                    }
                  }}
                />
              }
              description={gt`Tag placement:${{ id }}. Accounts are tried from the top.`}
              control={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Delete profile ${{ profile: profile.label }}`}
                  onClick={() => updateSettings(removePlacementProfile(profiles, policy, id))}
                >
                  <Trash2Icon />
                </Button>
              }
            >
              <ol className="flex flex-col gap-1.5 pb-3">
                {profile.entries.map((entry, index) => (
                  <li
                    key={`${entry.selection.instanceId}/${entry.selection.model}`}
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    <span className="w-5 text-end text-xs text-muted-foreground tabular-nums">
                      {index + 1}
                    </span>
                    {accountPicker({
                      selection: entry.selection,
                      label: gt`Account ${{ position: index + 1 }}`,
                      onPick: (selection) =>
                        saveProfiles(
                          replacePlacementEntrySelection(profiles, id, index, selection),
                        ),
                    })}
                    <Switch
                      aria-label={gt`Use account ${{ position: index + 1 }}`}
                      checked={entry.enabled}
                      onCheckedChange={(enabled) =>
                        saveProfiles(setPlacementEntryEnabled(profiles, id, index, enabled))
                      }
                    />
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Move account ${{ position: index + 1 }} up`}
                      disabled={index === 0}
                      onClick={() => saveProfiles(movePlacementEntry(profiles, id, index, -1))}
                    >
                      <ArrowUpIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Move account ${{ position: index + 1 }} down`}
                      disabled={index === profile.entries.length - 1}
                      onClick={() => saveProfiles(movePlacementEntry(profiles, id, index, 1))}
                    >
                      <ArrowDownIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Remove account ${{ position: index + 1 }}`}
                      onClick={() => saveProfiles(removePlacementEntry(profiles, id, index))}
                    >
                      <Trash2Icon />
                    </Button>
                  </li>
                ))}
                <li className="flex items-center gap-1.5 ps-6.5">
                  {accountPicker({
                    selection: null,
                    label: gt`Add an account`,
                    triggerLabel: gt`Add an account`,
                    onPick: (selection) => saveProfiles(addPlacementEntry(profiles, id, selection)),
                  })}
                </li>
              </ol>
            </SettingsRow>
          );
        })}
        <SettingsRow
          serverScoped
          settingKeys={["placementProfiles"]}
          mixed={mixed}
          title={gt`New profile`}
          description={
            mixed
              ? gt`The selected environments have different profiles. Saving replaces them all with the profiles shown here.`
              : gt`Pick a profile in the model picker, or let delegated tasks use one by role.`
          }
          control={
            <div className="flex items-center gap-1.5">
              <Input
                size="sm"
                className="w-40"
                aria-label={gt`New profile name`}
                placeholder={gt`New profile name`}
                value={newLabel}
                onChange={(event) => setNewLabel(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") addProfile();
                }}
              />
              <Button
                size="compact"
                variant="outline"
                disabled={newLabel.trim().length === 0}
                onClick={addProfile}
              >
                <PlusIcon />
                {gt({ context: "verb, creates a placement profile" })`Add`}
              </Button>
            </div>
          }
        />
      </SettingsSection>
      {profileIds.length > 0 ? (
        <SettingsSection
          id={rolesSetting.id}
          title={rolesSetting.title}
          description={gt`The profile a delegated task with this role runs in. Inherit uses the parent thread's profile.`}
        >
          {PLACEMENT_ROLES.map((role) => (
            <SettingsRow
              key={role}
              serverScoped
              settingKeys={["placementPolicy"]}
              mixed={mixed}
              title={<code>{role}</code>}
              control={
                <Select
                  value={policy.roleProfiles[role] ?? INHERIT}
                  onValueChange={(value) => {
                    if (value === null) return;
                    savePolicy(setRoleProfile(policy, role, value === INHERIT ? null : value));
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Profile for ${{ role }} tasks`}>
                    <SelectValue>
                      {(value: string | null) =>
                        value === null || value === INHERIT
                          ? gt({ context: "use the parent thread's placement profile" })`Inherit`
                          : (profiles[value]?.label ?? value)
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value={INHERIT}>
                      {gt({ context: "use the parent thread's placement profile" })`Inherit`}
                    </SelectItem>
                    {profileIds.map((profileId) => (
                      <SelectItem key={profileId} value={profileId}>
                        {profiles[profileId]!.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
          ))}
        </SettingsSection>
      ) : null}
    </>
  );
}
