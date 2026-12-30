import { useAtomValue } from "@effect/atom-react";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { otherMessageAuthorAtom, otherMessageDeviceAtom } from "../../state/threads";

/** The guest's name above their message, where "Sent by T3 Code" sits for server messages. */
export function GuestMessageName(props: { readonly name: string }) {
  const gt = useGT();
  return (
    <Text
      accessibilityLabel={gt`${{ name: props.name }} (guest)`}
      className="mb-1 pr-1 font-t3-medium text-2xs text-adaptive-fuchsia-600-300"
      numberOfLines={1}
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
  const gt = useGT();
  const target = {
    environmentId: props.threadRef.environmentId,
    threadId: props.threadRef.threadId,
    messageId: props.messageId,
  };
  const author = useAtomValue(otherMessageAuthorAtom(target));
  const device = useAtomValue(otherMessageDeviceAtom(target));
  if (author === undefined) return null;
  return (
    <Text className="mb-1 pr-1 font-t3-medium text-2xs text-foreground-muted" numberOfLines={1}>
      {[author ?? gt({ context: "another person whose name is unknown" })`Teammate`, device]
        .filter(Boolean)
        .join(" · ")}
    </Text>
  );
}

/**
 * First child of a sent guest bubble. Over the bubble color it gives the web's 14% fuchsia mix,
 * which every theme gets without a per-theme token.
 */
export function GuestBubbleTint() {
  return (
    <View pointerEvents="none" className="absolute inset-0 rounded-[20px] bg-fuchsia-500/14" />
  );
}

/** A pending guest bubble has a dashed edge and no fill. */
export const GUEST_PENDING_BUBBLE_CLASS_NAME =
  "min-w-0 rounded-[20px] border border-dashed border-adaptive-fuchsia-500-a50-300-a40 bg-transparent px-3.5 py-2.5";
