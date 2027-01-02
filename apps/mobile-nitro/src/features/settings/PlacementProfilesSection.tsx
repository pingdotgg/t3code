import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  addPlacementProfile,
  unifiedPlacementProfiles,
} from "@t3tools/client-runtime/state/placement-profiles";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, ValueRow } from "./controls.tsx";
import { usePlacementSettings } from "./usePlacementSettings.ts";

/** The profiles of every selected environment as one list; a change is saved to all of them. */
export function PlacementProfilesSection() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { targets, disabled, note, saveProfiles } = usePlacementSettings("placementProfiles");
  const profiles = unifiedPlacementProfiles(targets.map(({ settings }) => settings));
  const mixed = scopedSettingsAreMixed(targets, ["placementProfiles"]);
  const add = async () => {
    const base = m(msg({ context: "default name prefix" })`Profile`);
    const { id } = addPlacementProfile(profiles, base);
    if (await saveProfiles((current) => addPlacementProfile(current, base).profiles)) {
      navigation.push("Profile", { profileId: id });
    }
  };
  return (
    <GroupedSection
      title={m(msg("Profiles"))}
      footer={
        note ??
        (mixed
          ? m(
              msg(
                "The selected environments have different profiles. Saving replaces them all with the profiles shown here.",
              ),
            )
          : m(
              msg(
                "Threads in a profile run on its first account with usage left and move to the next one when it runs out. Each environment schedules its own threads.",
              ),
            ))
      }
    >
      {Object.entries(profiles).map(([id, profile]) => (
        <ValueRow
          key={id}
          icon="arrow.triangle.branch"
          label={profile.label}
          value={`${profile.entries.filter((entry) => entry.enabled).length}/${profile.entries.length}`}
          chevron="right"
          onPress={() => navigation.push("Profile", { profileId: id })}
        />
      ))}
      <ActionRow
        icon="plus"
        title={m(msg("Add profile"))}
        disabled={disabled}
        onPress={() => void add()}
      />
    </GroupedSection>
  );
}
