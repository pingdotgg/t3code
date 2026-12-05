import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { openSettings } from "../settings/settings-navigation";
import { T3ConnectComputerPicker } from "./T3ConnectComputerPicker";

/**
 * The full-screen first run: sign in, pick a computer, land in its threads. Launch opens it
 * for an app with no environment, and Home's empty state opens it again.
 */
export function WelcomeRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();

  return (
    <View
      collapsable={false}
      className="flex-1 bg-screen"
      style={{ paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, 12) }}
    >
      <View className="h-12 flex-row items-center justify-end px-4">
        <IconButton
          accessibilityLabel={gt`Close`}
          icon="xmark"
          onPress={() => navigation.goBack()}
        />
      </View>
      <ScrollView
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingHorizontal: 24,
          paddingVertical: 16,
        }}
      >
        <View className="w-full max-w-[430px]">
          <T3ConnectComputerPicker
            variant="landing"
            active={focused}
            autoOpenSingleComputer
            onSelectedLive={() => {
              if (navigation.isFocused()) navigation.goBack();
            }}
          />
        </View>
      </ScrollView>
      <View className="px-6">
        <Button
          tone="text"
          fullWidth
          label={gt`Advanced`}
          accessibilityHint={gt`Pair directly with a QR code or address`}
          // A reset: the pairing form replaces this screen instead of opening under it.
          onPress={() => openSettings(navigation, "SettingsEnvironmentNew", { mode: "direct" })}
        />
      </View>
    </View>
  );
}
