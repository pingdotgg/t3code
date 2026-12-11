import { useAuth } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect } from "react";
import { Image, Pressable, StatusBar, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { resetRootStack } from "../../lib/root-stack-reset";
import { environmentCatalog } from "../../connection/catalog";

export function WelcomeRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const availableHeight = height - insets.top - insets.bottom;
  const signIn = gt`Sign in to ${{ product: "T3 Connect" }}`;
  const pair = gt`Connect locally instead`;
  const focused = useIsFocused();
  const { isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const paired = useAtomValue(
    environmentCatalog.catalogValueAtom,
    (catalog) => catalog.entries.size > 0,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clerk and pairing finish outside this screen. Leave any link or subsequent setup sheet in control.
  useEffect(() => {
    if (focused) {
      if (isSignedIn || paired) navigation.goBack();
      return;
    }
    const routes = navigation.getState()?.routes;
    if (
      isSignedIn &&
      routes?.at(-2)?.name === "Welcome" &&
      routes.at(-1)?.name === "SettingsAuth"
    ) {
      resetRootStack(navigation, (state) => ({
        ...state,
        index: state.index - 2,
        routes: state.routes.slice(0, -2),
      }));
    }
  }, [focused, isSignedIn, navigation, paired]);

  return (
    <View className="flex-1 bg-black">
      {focused ? <StatusBar barStyle="light-content" /> : null}
      <ScreenScrollView
        contentInsetAdjustmentBehavior="never"
        showsVerticalScrollIndicator={false}
        alwaysBounceVertical={false}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "center",
          alignItems: "center",
          paddingTop: insets.top,
          paddingBottom: Math.max(insets.bottom, 20) + 24,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        <View
          style={{
            width: "100%",
            maxWidth: 600,
            aspectRatio: 640 / 380,
            maxHeight: Math.min(356, Math.max(140, availableHeight - 322)),
          }}
        >
          <Image
            source={require("../../../assets/welcome.jpg")}
            accessible={false}
            resizeMode="contain"
            style={{ width: "100%", height: "100%" }}
          />
        </View>
        <View className="mt-4 w-full max-w-[432px] items-center px-6">
          <Text
            accessibilityRole="header"
            className="text-center font-t3-bold text-white"
            style={{ fontSize: 32, lineHeight: 39, letterSpacing: -1.25 }}
          >
            {gt`Welcome to ${{ product: "T3 Code" }}`}
          </Text>
          <Text
            className="mt-3 max-w-[246px] text-center"
            style={{ fontSize: 17, lineHeight: 24, color: "#aaa9b2" }}
          >
            {gt`Sign in once to connect to all your computers.`}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={signIn}
            onPress={() => navigation.navigate("SettingsAuth")}
            className="mt-9 min-h-[54px] w-full flex-row items-center justify-center gap-2.5 rounded-[18px] bg-white px-4 py-3 active:opacity-75"
          >
            <Text className="shrink text-center font-t3-bold text-black" style={{ fontSize: 17 }}>
              {signIn}
            </Text>
            <SymbolView name="arrow.right" size={17} weight="semibold" tintColor="#000000" />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pair}
            accessibilityHint={gt`Pair with a QR code or address`}
            onPress={() => navigation.navigate("ConnectionsNew", { mode: "direct" })}
            className="mt-3 min-h-[54px] w-full flex-row items-center justify-center gap-2.5 rounded-[18px] border border-white/15 bg-white/[0.06] px-4 py-3 active:opacity-70"
          >
            <SymbolView name="qrcode.viewfinder" size={19} tintColor="#e1e0e7" />
            <Text className="shrink text-center font-t3-medium text-white" style={{ fontSize: 16 }}>
              {pair}
            </Text>
          </Pressable>
        </View>
      </ScreenScrollView>
    </View>
  );
}
