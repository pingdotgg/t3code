import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";

import { useControlTheme } from "../../components/ui/useControlTheme";
import { useFleetUpdateIndicator } from "./fleetUpdateStore";

export function useFleetUpdateButton() {
  const gt = useGT();
  const navigation = useNavigation();
  const { colors, colorScheme } = useControlTheme();
  const indicator = useFleetUpdateIndicator();
  const onPress = () => navigation.navigate("FleetUpdate");
  switch (indicator) {
    case "available":
      return {
        accessibilityLabel: gt`Fleet updates available`,
        tintColor: colorScheme === "dark" ? "#34d399" : "#047857",
        onPress,
      };
    case "running":
      return {
        accessibilityLabel: gt`Updating fleet`,
        tintColor: colors["--color-primary-text"],
        onPress,
      };
    case "failed":
      return {
        accessibilityLabel: gt`Fleet update failed`,
        tintColor: colors["--color-danger-foreground"],
        onPress,
      };
    case "idle":
      return { accessibilityLabel: gt`Update fleet`, onPress };
  }
}
