import { msg } from "gt-i18n";
import {
  Image,
  ScrollView,
  ScrollViewContent,
  Text,
  useRootContext,
  View,
} from "nitro-ui-renderer";

import welcome from "../../../../mobile/assets/welcome.jpg";
import { useMessages } from "../../i18n/messages.ts";
import { useViewControllerSize } from "../../navigation/createSheetStackNavigator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";

const buttonLayout = {
  minHeight: 54,
  alignSelf: "stretch",
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "center",
  gap: 10,
  paddingLeft: 16,
  paddingRight: 16,
  paddingTop: 12,
  paddingBottom: 12,
} as const;

export function WelcomeScreen(props: {
  readonly onSignIn: () => void;
  readonly onPair: () => void;
}) {
  const m = useMessages();
  const { width, height } = useViewControllerSize(useRootContext());
  const insets = useSafeArea("top", "bottom", "left", "right");
  const availableHeight = Math.max(0, height - insets.top - insets.bottom);
  const artWidth = Math.min(600, Math.max(0, width - insets.left - insets.right));
  return (
    <ScrollView
      style={{ background: "#000000" }}
      contentInsetAdjustmentBehavior="never"
      showsVerticalScrollIndicator={false}
    >
      <ScrollViewContent
        layout={{
          alignItems: "center",
          justifyContent: "center",
          minHeight: height,
          paddingTop: insets.top,
          paddingLeft: insets.left,
          paddingRight: insets.right,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <Image
          image={welcome}
          resizeMode="contain"
          layout={{
            width: artWidth,
            height: Math.min((artWidth * 380) / 640, Math.max(140, availableHeight - 322)),
          }}
        />
        <View
          layout={{
            width: "100%",
            maxWidth: 432,
            marginTop: 16,
            alignItems: "center",
            paddingLeft: 24,
            paddingRight: 24,
          }}
        >
          <Text
            fontSize={32}
            lineHeight={39}
            fontWeight="bold"
            color="#ffffff"
            numberOfLines={0}
            textAlign="center"
          >
            {m(msg`Welcome to ${{ product: "T3 Code" }}`)}
          </Text>
          <Text
            fontSize={17}
            lineHeight={24}
            color="#aaa9b2"
            numberOfLines={0}
            textAlign="center"
            layout={{ marginTop: 12, maxWidth: 246 }}
          >
            {m(msg("Sign in once to connect to all your computers."))}
          </Text>
          <Pressable
            onPress={props.onSignIn}
            layout={{
              marginTop: 36,
              ...buttonLayout,
            }}
            style={{ background: "#ffffff", cornerRadius: 18 }}
          >
            <Text
              fontSize={17}
              fontWeight="bold"
              color="#000000"
              numberOfLines={0}
              textAlign="center"
              layout={{ flexShrink: 1 }}
            >
              {m(msg`Sign in to ${{ product: "T3 Connect" }}`)}
            </Text>
            <Icon name="arrow.right" size={17} color="#000000" />
          </Pressable>
          <Pressable
            onPress={props.onPair}
            layout={{
              marginTop: 12,
              ...buttonLayout,
              borderWidth: 1,
            }}
            style={{ background: "#101010", borderColor: "#343434", cornerRadius: 18 }}
          >
            <Icon name="qrcode.viewfinder" size={19} color="#e1e0e7" />
            <Text
              fontSize={16}
              fontWeight="medium"
              color="#ffffff"
              numberOfLines={0}
              textAlign="center"
              layout={{ flexShrink: 1 }}
            >
              {m(msg("Connect locally instead"))}
            </Text>
          </Pressable>
        </View>
      </ScrollViewContent>
    </ScrollView>
  );
}
