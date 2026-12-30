import { useAtomValue } from "@effect/atom-react";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { otherMessageAuthorAtom, otherMessageDeviceAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";

// Web's 14% fuchsia mix over the bubble color, without needing a per-theme token.
const GUEST_TINT_COLOR = "rgba(217, 70, 239, 0.14)";
const GUEST_PENDING_BORDER_LIGHT = "rgba(217, 70, 239, 0.5)";
const GUEST_PENDING_BORDER_DARK = "rgba(240, 171, 252, 0.4)";

/** The guest's name above their message, where "Sent by T3 Code" sits for server messages. */
export function GuestMessageName(props: { readonly name: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={11}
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

/** Another account's name above its message; nothing on the user's own. */
export function OtherAuthorName(props: {
  readonly threadRef: ScopedThreadRef;
  readonly messageId: MessageId;
}) {
  const m = useMessages();
  const theme = useTheme();
  const target = {
    environmentId: props.threadRef.environmentId,
    threadId: props.threadRef.threadId,
    messageId: props.messageId,
  };
  const author = useAtomValue(otherMessageAuthorAtom(target));
  const device = useAtomValue(otherMessageDeviceAtom(target));
  if (author === undefined) return null;
  return (
    <Text
      fontSize={11}
      fontWeight="medium"
      color={theme.muted}
      numberOfLines={1}
      iosRenderer="label"
      layout={{ marginRight: 4 }}
    >
      {[author ?? m(msg({ context: "another person whose name is unknown" })`Teammate`), device]
        .filter(Boolean)
        .join(" · ")}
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
