import { useAtomValue } from "@effect/atom-react";
import {
  addPlacementProfileEntry,
  describePlacementEntry,
  listablePlacementProfiles,
  movePlacementEntry,
  type PlacementProfileListEntry,
  putPlacementEntry,
  removePlacementEntry,
  removePlacementProfile,
  renamePlacementProfile,
  setPlacementEntryEnabled,
  unifiedPlacementProfiles,
} from "@t3tools/client-runtime/state/placement-profiles";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isPlacementProfileEntry, PLACEMENT_INSTANCE_ID } from "@t3tools/contracts/placement";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { confirmAlert, prompt } from "../../ui/uikit.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { ActionRow, Note, SettingsPage, ValueRow } from "./controls.tsx";
import { SettingsFilterBar } from "./EnvironmentPicker.tsx";
import { usePlacementSettings } from "./usePlacementSettings.ts";

/** One profile: its name and the accounts and profiles it tries, for every selected environment. */
export function ProfileScreen() {
  const { profileId } = useRoute().params as SettingsRoutes["Profile"];
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { targets, disabled, note, saveProfiles } = usePlacementSettings("placementProfiles");
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const providersOf = (target: (typeof targets)[number]) =>
    providersByEnvironment.get(target.environment.environmentId) ?? [];
  const providers = targets.flatMap(providersOf);
  const profiles = unifiedPlacementProfiles(targets.map(({ settings }) => settings));
  const profile = profiles[profileId];
  // The model sheet stays open over later renders, so its picks save to what is selected by then.
  const latest = useRef(saveProfiles);
  useLayoutEffect(() => {
    latest.current = saveProfiles;
  });
  if (profile === undefined) {
    return (
      <View layout={{ flex: 1 }}>
        <SettingsFilterBar title={m(msg("Profiles"))} />
        <SettingsPage>
          <Note>{m(msg("The selected environments don't have this profile."))}</Note>
        </SettingsPage>
      </View>
    );
  }
  const listable = listablePlacementProfiles(profiles, profileId);

  /** Picks the model of a listed account, or of a new one while `selection` is null. */
  const pickModel = (selection: ModelSelection | null) => {
    const shown =
      targets.find((target) =>
        providersOf(target).some(({ instanceId }) => instanceId === selection?.instanceId),
      ) ?? targets[0];
    if (shown === undefined) return;
    let previous = selection;
    openModelPickerForDraft({
      environmentId: shown.environment.environmentId,
      projectId: null,
      selection,
      offersProvider: ({ instanceId }) => instanceId !== PLACEMENT_INSTANCE_ID,
      onSelectModel: (next) => {
        const replaced = previous;
        previous = next;
        void latest.current((current) => putPlacementEntry(current, profileId, replaced, next));
      },
    });
  };

  const rename = async () => {
    const label = (
      await prompt({
        title: m(msg("Profile name")),
        initialValue: profile.label,
        confirmText: m(msg("Save")),
      })
    )?.trim();
    if (label === undefined || label === "" || label === profile.label) return;
    await saveProfiles((current) => renamePlacementProfile(current, profileId, label));
  };

  const remove = async () => {
    const confirmed = await confirmAlert({
      title: m(msg`Delete profile ${{ profile: profile.label }}?`),
      message: "",
      confirmTitle: m(msg("Delete")),
      destructive: true,
    });
    if (!confirmed) return;
    if (await saveProfiles((current) => removePlacementProfile(current, profileId))) {
      if (navigation.isFocused()) navigation.goBack();
    }
  };

  const act = (action: string, entry: PlacementProfileListEntry, index: number) => {
    switch (action) {
      case "open":
        if (isPlacementProfileEntry(entry)) {
          navigation.push("Profile", { profileId: entry.profile });
        } else pickModel(entry.selection);
        return;
      case "up":
      case "down":
        void saveProfiles((current) =>
          movePlacementEntry(current, profileId, index, action === "up" ? -1 : 1),
        );
        return;
      case "toggle":
        void saveProfiles((current) =>
          setPlacementEntryEnabled(current, profileId, index, !entry.enabled),
        );
        return;
      case "remove":
        void saveProfiles((current) => removePlacementEntry(current, profileId, index));
    }
  };

  return (
    <View layout={{ flex: 1 }}>
      <SettingsFilterBar title={profile.label} />
      <SettingsPage>
        <GroupedSection
          footer={
            note ?? m(msg("Pick a profile in the model picker, or pass it to a delegated task."))
          }
        >
          <ValueRow
            label={m(msg("Profile name"))}
            value={profile.label}
            chevron="right"
            disabled={disabled}
            onPress={() => void rename()}
          />
        </GroupedSection>
        <GroupedSection
          title={m(msg("Providers"))}
          footer={m(
            msg(
              "Tried from the top. A profile in the list stands for its own providers at that place. Profiles cannot list each other in a loop.",
            ),
          )}
        >
          {profile.entries.map((entry, index) => {
            const { title, detail } = describePlacementEntry(entry, profiles, providers);
            const nested = isPlacementProfileEntry(entry);
            const label = `${index + 1}. ${title}`;
            const item = { group: "", on: false };
            return (
              <ValueRow
                key={
                  nested
                    ? `profile:${entry.profile}`
                    : `${entry.selection.instanceId}/${entry.selection.model}`
                }
                label={label}
                {...(detail === null ? {} : { line: detail })}
                value={entry.enabled ? "" : m(msg("Off"))}
                chevron="menu"
                disabled={disabled}
                menu={
                  <MenuOverlay
                    accessibilityTitle={label}
                    items={[
                      {
                        ...item,
                        id: "open",
                        title: nested ? m(msg("Open profile")) : m(msg("Change model")),
                      },
                      { ...item, id: "up", title: m(msg("Move up")), disabled: index === 0 },
                      {
                        ...item,
                        id: "down",
                        title: m(msg("Move down")),
                        disabled: index === profile.entries.length - 1,
                      },
                      {
                        ...item,
                        id: "toggle",
                        title: entry.enabled ? m(msg("Turn off")) : m(msg("Turn on")),
                      },
                      { ...item, id: "remove", title: m(msg("Remove")), destructive: true },
                    ]}
                    onSelect={(action) => act(action, entry, index)}
                  />
                }
              />
            );
          })}
          <ActionRow
            icon="plus"
            title={m(msg("Add a provider"))}
            disabled={disabled}
            onPress={() => pickModel(null)}
          />
          {listable.length === 0 ? null : (
            <View>
              <ActionRow icon="plus" title={m(msg("Add another profile"))} disabled={disabled} />
              {disabled ? null : (
                <MenuOverlay
                  accessibilityTitle={m(msg("Add another profile"))}
                  items={listable.map((id) => ({
                    id,
                    title: profiles[id]!.label,
                    group: "",
                    on: false,
                  }))}
                  onSelect={(id) =>
                    void saveProfiles((current) => addPlacementProfileEntry(current, profileId, id))
                  }
                />
              )}
            </View>
          )}
        </GroupedSection>
        <GroupedSection>
          <ActionRow
            icon="trash"
            title={m(msg("Delete profile"))}
            destructive
            disabled={disabled}
            onPress={() => void remove()}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
