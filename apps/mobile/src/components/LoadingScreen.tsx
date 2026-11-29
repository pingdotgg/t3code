import { StatusBar, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppActivityIndicator } from "./ui/AppActivityIndicator";
import { AppAmbientBackground } from "./ui/AppAmbientBackground";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";

import { AppText as Text } from "./ui/AppText";
import { BrandMark } from "./BrandMark";

export function LoadingScreen(props: {
  readonly message: string;
  readonly embedded?: boolean;
  readonly messagePlacement?: "above-spinner" | "below-spinner";
}) {
  const { themeAppearance: colorScheme } = useAppearancePreferences();
  const insets = useSafeAreaInsets();
  const messagePlacement = props.messagePlacement ?? "below-spinner";

  return (
    <View
      className={props.embedded || colorScheme === "dark" ? "flex-1" : "flex-1 bg-screen"}
      style={{ paddingTop: props.embedded ? 0 : insets.top }}
    >
      {props.embedded ? null : <AppAmbientBackground />}
      <StatusBar barStyle={colorScheme === "dark" ? "light-content" : "dark-content"} />
      <View className="flex-1 items-center justify-center gap-5 px-6">
        <BrandMark compact />
        {messagePlacement === "above-spinner" ? (
          <Text className="font-t3-bold text-lg text-foreground">{props.message}</Text>
        ) : null}
        <AppActivityIndicator size="large" />
        {messagePlacement === "below-spinner" ? (
          <Text className="font-t3-bold text-lg text-foreground">{props.message}</Text>
        ) : null}
      </View>
    </View>
  );
}
