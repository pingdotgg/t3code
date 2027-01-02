import { useAtomValue } from "@effect/atom-react";
import { StackActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  addPlacementProfileEntry,
  describePlacementEntry,
  listablePlacementProfiles,
  movePlacementEntry,
  putPlacementEntry,
  removePlacementEntry,
  removePlacementProfile,
  renamePlacementProfile,
  setPlacementEntryEnabled,
  unifiedPlacementProfiles,
} from "@t3tools/client-runtime/state/placement-profiles";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isPlacementProfileEntry, PLACEMENT_INSTANCE_ID } from "@t3tools/contracts/placement";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { usePlacementSettings } from "./usePlacementSettings";

/** One profile: its name and the accounts and profiles it tries, for every selected environment. */
export function SettingsProfileRouteScreen({
  route,
}: StaticScreenProps<{ readonly profileId: string }>) {
  const { profileId } = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { targets, disabled, note, saveProfiles } = usePlacementSettings("placementProfiles");
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const providers = targets.flatMap(
    ({ environment }) => providersByEnvironment.get(environment.environmentId) ?? [],
  );
  const profiles = unifiedPlacementProfiles(targets.map(({ settings }) => settings));
  const profile = profiles[profileId];
  const listable = listablePlacementProfiles(profiles, profileId);
  if (profile === undefined) {
    return (
      <SettingsScreen title={gt`Profiles`} menus={[environmentMenu]}>
        <Text className="p-5 text-base text-foreground-muted">
          {gt`The selected environments don't have this profile.`}
        </Text>
      </SettingsScreen>
    );
  }
  const addProfileRow = (
    <ListRowLayout icon="plus" label={gt`Add another profile`} disabled={disabled} />
  );
  return (
    <SettingsScreen title={profile.label} menus={[environmentMenu]}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4 pb-9"
      >
        <SettingsSection
          footer={note ?? gt`Pick a profile in the model picker, or pass it to a delegated task.`}
        >
          <ListRow
            label={gt`Profile name`}
            detail={profile.label}
            disabled={disabled}
            onPress={() =>
              void Dialog.prompt({
                title: gt`Profile name`,
                initialValue: profile.label,
                confirmText: gt`Save`,
                onConfirm: (label) => {
                  if (label.trim() !== "" && label.trim() !== profile.label)
                    void saveProfiles((current) =>
                      renamePlacementProfile(current, profileId, label),
                    );
                },
              })
            }
          />
        </SettingsSection>
        <SettingsSection
          title={gt`Providers`}
          footer={gt`Tried from the top. A profile in the list stands for its own providers at that place. Profiles cannot list each other in a loop.`}
        >
          {profile.entries.map((entry, index) => {
            const { title, detail } = describePlacementEntry(entry, profiles, providers);
            const nested = isPlacementProfileEntry(entry);
            const instanceId = nested ? PLACEMENT_INSTANCE_ID : entry.selection.instanceId;
            const driver = providers.find(
              (candidate) => candidate.instanceId === instanceId,
            )?.driver;
            const description = [detail, entry.enabled ? null : gt`Off`]
              .filter((part) => part !== null)
              .join(" · ");
            const row = (
              <ListRowLayout
                leading={driver === undefined ? null : <ProviderIcon provider={driver} size={20} />}
                label={`${index + 1}. ${title}`}
                {...(description === "" ? {} : { description })}
                dimmed={!entry.enabled}
                disabled={disabled}
              />
            );
            const key = nested
              ? `profile:${entry.profile}`
              : `${entry.selection.instanceId}/${entry.selection.model}`;
            if (disabled) return <Pressable key={key}>{row}</Pressable>;
            return (
              <Menu
                key={key}
                actions={[
                  nested
                    ? { id: "open", title: gt`Open profile`, image: "chevron.right" }
                    : { id: "model", title: gt`Change model`, image: "brain" },
                  {
                    id: "up",
                    title: gt`Move up`,
                    image: "arrow.up",
                    attributes: { disabled: index === 0 },
                  },
                  {
                    id: "down",
                    title: gt`Move down`,
                    image: "arrow.down",
                    attributes: { disabled: index === profile.entries.length - 1 },
                  },
                  { id: "toggle", title: entry.enabled ? gt`Turn off` : gt`Turn on` },
                  {
                    id: "remove",
                    title: gt`Remove`,
                    image: "trash",
                    attributes: { destructive: true },
                  },
                ]}
                onPressAction={({ nativeEvent }) => {
                  switch (nativeEvent.event) {
                    case "open":
                      if (nested)
                        // `navigate` would replace this page, and Back would skip it.
                        navigation.dispatch(
                          StackActions.push("SettingsProfile", { profileId: entry.profile }),
                        );
                      return;
                    case "model":
                      if (!nested)
                        navigation.navigate("SettingsProfileModel", {
                          profileId,
                          selection: entry.selection,
                        });
                      return;
                    case "up":
                    case "down": {
                      const delta = nativeEvent.event === "up" ? -1 : 1;
                      void saveProfiles((current) =>
                        movePlacementEntry(current, profileId, index, delta),
                      );
                      return;
                    }
                    case "toggle":
                      void saveProfiles((current) =>
                        setPlacementEntryEnabled(current, profileId, index, !entry.enabled),
                      );
                      return;
                    case "remove":
                      void saveProfiles((current) =>
                        removePlacementEntry(current, profileId, index),
                      );
                  }
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={[`${index + 1}. ${title}`, description]
                    .filter(Boolean)
                    .join(", ")}
                  className="active:opacity-70"
                >
                  {row}
                </Pressable>
              </Menu>
            );
          })}
          <ListActionRow
            icon="plus"
            label={gt`Add a provider`}
            disabled={disabled}
            onPress={() =>
              navigation.navigate("SettingsProfileModel", { profileId, selection: null })
            }
          />
          {listable.length === 0 ? null : disabled ? (
            addProfileRow
          ) : (
            <Menu
              actions={listable.map((id) => ({ id, title: profiles[id]!.label }))}
              onPressAction={({ nativeEvent }) =>
                void saveProfiles((current) =>
                  addPlacementProfileEntry(current, profileId, nativeEvent.event),
                )
              }
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Add another profile`}
                className="active:opacity-70"
              >
                {addProfileRow}
              </Pressable>
            </Menu>
          )}
        </SettingsSection>
        <SettingsSection>
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Delete profile`}
            disabled={disabled}
            onPress={() =>
              void Dialog.confirm({
                title: gt`Delete profile ${{ profile: profile.label }}?`,
                confirmText: gt`Delete`,
                destructive: true,
                onConfirm: () =>
                  void saveProfiles((current) => removePlacementProfile(current, profileId)).then(
                    (saved) => {
                      if (saved && navigation.isFocused()) navigation.goBack();
                    },
                  ),
              })
            }
          />
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}

const offersProvider = (provider: ServerProvider) => provider.instanceId !== PLACEMENT_INSTANCE_ID;

/** Picks the model of one account in a profile, or of a new one while `selection` is null. */
export function SettingsProfileModelRouteScreen({
  route,
}: StaticScreenProps<{
  readonly profileId: string;
  readonly selection: ModelSelection | null;
}>) {
  const { profileId } = route.params;
  const navigation = useNavigation();
  const { targets, saveProfiles } = usePlacementSettings("placementProfiles");
  const [selection, setSelection] = useState(route.params.selection);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const environmentId =
    (
      targets.find(({ environment }) =>
        providersByEnvironment
          .get(environment.environmentId)
          ?.some((provider) => provider.instanceId === selection?.instanceId),
      ) ?? targets[0]
    )?.environment.environmentId ?? null;
  const config = useEnvironmentServerConfig(environmentId);
  const pick = (next: ModelSelection) => {
    setSelection(next);
    void saveProfiles((current) => putPlacementEntry(current, profileId, selection, next));
  };
  return (
    <ThreadSettingsPickerScreen
      environmentId={environmentId}
      projectId={null}
      cwd={null}
      providerGroups={groupByProvider(
        buildModelOptions(
          config && { ...config, providers: config.providers.filter(offersProvider) },
          selection,
          undefined,
          null,
        ),
      )}
      offersProvider={offersProvider}
      selectedModel={selection}
      prompt=""
      onPromptChange={() => {}}
      onSelectModel={(option) => pick(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selection) pick({ ...selection, options });
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
