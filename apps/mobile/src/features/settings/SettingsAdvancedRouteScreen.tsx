import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

export function SettingsAdvancedRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt("Advanced")}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection>
          <SettingsRow icon="stethoscope" label={gt("Diagnostics")} target="SettingsDiagnostics" />
          <SettingsRow icon="flask" label={gt("Features")} target="SettingsLabs" />
          <SettingsRow
            icon="arrow.clockwise"
            label={gt("Maintenance")}
            target="SettingsEnvironmentMaintenance"
          />
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}
