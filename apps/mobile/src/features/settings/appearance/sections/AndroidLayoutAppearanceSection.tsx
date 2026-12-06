import { useGT } from "gt-react-native";

import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";

export function AndroidLayoutAppearanceSection() {
  const gt = useGT();
  const { isReady, androidRoundedScreenCorners, setAndroidRoundedScreenCorners } =
    useAppearancePreferences();

  return (
    <SettingsSection title={gt({ context: "settings section for Android screen layout" })`Layout`}>
      <SettingsSwitchRow
        disabled={!isReady}
        label={gt`Rounded screen corners`}
        subtitle={gt`Curve the top corners of screens below the header bar.`}
        onValueChange={setAndroidRoundedScreenCorners}
        value={androidRoundedScreenCorners}
      />
    </SettingsSection>
  );
}
