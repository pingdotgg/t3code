import {
  addPlacementProfile,
  unifiedPlacementProfiles,
} from "@t3tools/client-runtime/state/placement-profiles";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";

import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { pushSettingsPage } from "../settings-navigation";
import { usePlacementSettings } from "../usePlacementSettings";
import { SettingsSection } from "./SettingsSection";

/** The profiles of every selected environment as one list; a change is saved to all of them. */
export function PlacementProfilesSection() {
  const gt = useGT();
  const navigation = useNavigation();
  const { targets, disabled, note, saveProfiles } = usePlacementSettings("placementProfiles");
  const profiles = unifiedPlacementProfiles(targets.map(({ settings }) => settings));
  const mixed = scopedSettingsAreMixed(targets, ["placementProfiles"]);
  const add = () => {
    const base = gt({ context: "default name prefix" })`Profile`;
    const { id } = addPlacementProfile(profiles, base);
    void saveProfiles((current) => addPlacementProfile(current, base).profiles).then((saved) => {
      if (saved) pushSettingsPage(navigation, "SettingsProfile", { profileId: id });
    });
  };
  return (
    <SettingsSection
      title={gt`Profiles`}
      footer={
        note ??
        (mixed
          ? gt`The selected environments have different profiles. Saving replaces them all with the profiles shown here.`
          : gt`Threads in a profile run on its first account with usage left and move to the next one when it runs out. Each environment schedules its own threads.`)
      }
    >
      {Object.entries(profiles).map(([id, profile]) => (
        <ListRow
          key={id}
          icon="arrow.triangle.branch"
          label={profile.label}
          detail={`${profile.entries.filter((entry) => entry.enabled).length}/${profile.entries.length}`}
          onPress={() => pushSettingsPage(navigation, "SettingsProfile", { profileId: id })}
        />
      ))}
      <ListActionRow icon="plus" label={gt`Add profile`} disabled={disabled} onPress={add} />
    </SettingsSection>
  );
}
