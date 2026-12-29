import { useAdaptiveWorkspaceLayout } from "../../../layout/adaptive-workspace-context";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListChoiceRow as SettingsChoiceRow } from "../../../../components/ui/ListChoiceRow";
import { SettingsSection } from "../../components/SettingsSection";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";

export function AndroidNavigationAppearanceSection() {
  const gt = useGT();
  const { isReady, androidNavigationStyle, setAndroidNavigationStyle } = useAppearancePreferences();
  const { layout } = useAdaptiveWorkspaceLayout();
  if (!layout.usesSplitView) return null;
  return (
    <SettingsSection title={gt({ context: "navigation bar style" })`Navigation`}>
      <View accessibilityRole="radiogroup">
        <SettingsChoiceRow
          label="One UI"
          description={gt`Floating navigation with a separate compose button.`}
          disabled={!isReady}
          selected={androidNavigationStyle === "one-ui"}
          onPress={() => setAndroidNavigationStyle("one-ui")}
        />
        <SettingsChoiceRow
          label="Material"
          description={gt`Standard Android navigation bar and side rail.`}
          disabled={!isReady}
          selected={androidNavigationStyle === "material"}
          onPress={() => setAndroidNavigationStyle("material")}
          separated
        />
      </View>
    </SettingsSection>
  );
}
