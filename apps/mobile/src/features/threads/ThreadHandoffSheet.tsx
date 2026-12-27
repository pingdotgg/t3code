import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Haptics from "expo-haptics";
import { msg, T, useMessages } from "gt-react-native";
import { Platform, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { ThreadHandoffForm } from "./ThreadHandoffForm";

const TITLE = msg("Continue on another machine");

/** The machines a thread can move to. The sheet closes as the move starts. */
export function ThreadHandoffSheet({
  route,
}: StaticScreenProps<ScopedThreadRef & { readonly target?: EnvironmentId | undefined }>) {
  const { target, ...threadRef } = route.params;
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const close = () => navigation.goBack();
  const content = (
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-4 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <Text className="text-sm leading-normal text-foreground-secondary">
        <T>
          The thread moves with its conversation and its code, including commits you have not pushed
          and uncommitted changes. This copy becomes read-only.
        </T>
      </Text>
      <ThreadHandoffForm
        threadRef={threadRef}
        target={target}
        sheet={{
          isOpen: navigation.isFocused,
          close: () => {
            void Haptics.selectionAsync();
            close();
          },
        }}
      />
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader presentation="native" title={m(TITLE)} onClose={close} />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
