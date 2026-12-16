import { Text, View } from "nitro-ui-renderer";

import { useTheme } from "../../ui/theme.ts";
import { useChatTypography } from "./chatTypography.ts";

// Web's 14% fuchsia mix over the bubble color, without needing a per-theme token.
const GUEST_TINT_COLOR = "rgba(217, 70, 239, 0.14)";
const GUEST_PENDING_BORDER_LIGHT = "rgba(217, 70, 239, 0.5)";
const GUEST_PENDING_BORDER_DARK = "rgba(240, 171, 252, 0.4)";

/** The guest's name above their message, where "Sent by T3 Code" sits for server messages. */
export function GuestMessageName(props: { readonly name: string }) {
  const theme = useTheme();
  const textStyle = useChatTypography();
  return (
    <Text
      {...textStyle.caption}
      fontWeight="medium"
      color={theme.request}
      numberOfLines={1}
      iosRenderer="label"
      layout={{ marginRight: 4 }}
    >
      {props.name}
    </Text>
  );
}

/** First child of a sent guest bubble, adding the 14% fuchsia tint over the user bubble. */
export function GuestBubbleTint() {
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      style={{ background: GUEST_TINT_COLOR, cornerRadius: 20 }}
    />
  );
}

export function guestPendingBorderColor(appearance: "light" | "dark"): string {
  return appearance === "dark" ? GUEST_PENDING_BORDER_DARK : GUEST_PENDING_BORDER_LIGHT;
}
