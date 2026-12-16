import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useQuietThreadShell } from "../../state/entities";
import { useThreadQueuedCount } from "../threads/ThreadQueueControl";
import { threadRowStatusLabel } from "../threads/thread-list-v2-items";
import { openBotSheet } from "./bot-navigation";

/** Material's resting FAB elevation, which the Compose New thread button also uses. */
const FAB_ELEVATION = { elevation: 6 } as const;

/** Opens the bot sheet, and shows whether the bot is working or waiting on you. */
export function BotFab(props: {
  readonly target: BotTarget;
  readonly size: number;
  readonly iconSize: number;
  readonly style: StyleProp<ViewStyle>;
}) {
  const gt = useGT();
  const m = useMessages();
  const ref = scopeThreadRef(props.target.environmentId, props.target.threadId);
  const shell = useQuietThreadShell(ref);
  const status = shell === null ? "ready" : resolveThreadListStatus(shell);
  const working = status === "working" || status === "preparing";
  const awaitingUser = status === "approval" || status === "input" || status === "request";
  const statusLabel = threadRowStatusLabel(status, { goalActive: false, unread: false });
  const statusText = statusLabel ? m(statusLabel.label) : null;
  return (
    <View
      pointerEvents="box-none"
      className="absolute rounded-full bg-secondary"
      style={[props.style, { width: props.size, height: props.size }, FAB_ELEVATION]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Open bot`}
        accessibilityValue={statusText ? { text: statusText } : undefined}
        accessibilityState={{ busy: working }}
        onPress={() => openBotSheet(props.target)}
        android_ripple={{ foreground: true }}
        className="flex-1 items-center justify-center overflow-hidden rounded-full"
      >
        <SymbolView
          name="robot"
          size={props.iconSize}
          tintColorClassName="accent-secondary-foreground"
        />
      </Pressable>
      {working ? (
        <BotWorkBadge threadRef={ref} />
      ) : awaitingUser ? (
        <View className="absolute right-0 top-0 size-3 rounded-full bg-warning-foreground" />
      ) : null}
    </View>
  );
}

/**
 * The queued count, or a spinner when nothing is queued. Reads the thread detail, so it mounts
 * only while the bot works.
 */
function BotWorkBadge(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const queued = useThreadQueuedCount(props.threadRef);
  if (queued === 0) {
    return (
      <View
        importantForAccessibility="no-hide-descendants"
        className="absolute -right-1 -top-1 size-5 items-center justify-center rounded-full bg-secondary"
      >
        <AppActivityIndicator size={14} colorClassName="accent-adaptive-sky-600-400" />
      </View>
    );
  }
  return (
    <View
      accessible
      accessibilityLabel={gt`${plural({ count: queued }, { other: part`${{ count: queued }} queued` })}`}
      className="absolute -right-1 -top-1 h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1"
    >
      <Text className="text-2xs font-t3-bold text-primary-foreground">{queued}</Text>
    </View>
  );
}
