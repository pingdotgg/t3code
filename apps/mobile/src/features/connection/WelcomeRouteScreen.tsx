import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { CompactBrandTitle } from "../../components/CompactBrandTitle";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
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
      {/* The brand sits where Home's header has it, so closing reads as one surface. */}
      <View className="h-[44px] flex-row items-center justify-between pl-[16px] pr-[15px]">
        <CompactBrandTitle accessibilityLabel="T3 Code" />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Close`}
          hitSlop={8}
          onPress={() => navigation.goBack()}
          className="size-[34px] items-center justify-center rounded-full bg-grouped-card active:opacity-70"
        >
          <SymbolView
            name="xmark"
            size={12}
            weight="bold"
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      </View>
      <ScrollView
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerStyle={{
          flexGrow: 1,
          alignItems: "center",
          paddingHorizontal: 16,
          paddingTop: 24,
          paddingBottom: 4,
        }}
      >
        <View className="w-full max-w-[430px] grow justify-center">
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
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt`Pair directly with a QR code or address`}
        // A reset: the pairing form replaces this screen instead of opening under it.
        onPress={() => openSettings(navigation, "SettingsEnvironmentNew", { mode: "direct" })}
        className="h-11 items-center justify-center active:opacity-70"
      >
        <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Connect locally instead`}</Text>
      </Pressable>
    </View>
  );
}
