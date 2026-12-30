import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import { displayName } from "@t3tools/client-runtime/state/team-relay-messaging";
import { nextTypingExpiry, typingPeople } from "@t3tools/client-runtime/state/team-relay-presence";
import type {
  TeamRelayChatOverview,
  TeamRelayPresenceStatus,
} from "@t3tools/contracts/teamRelayChat";
import { useNavigation } from "@react-navigation/native";
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Image, Platform, Pressable, View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { NativeStackScreenOptions } from "../../native/StackHeader";

export function usePresenceClock() {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Presence statuses lapse on this device's clock, so the header re-reads it every 30s.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export const PRESENCE_DOT_CLASS: Record<TeamRelayPresenceStatus, string | null> = {
  online: "bg-emerald-500",
  away: "bg-amber-500",
  dnd: "bg-rose-500",
  offline: null,
};

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return (parts[0] ?? "?").slice(0, 2).toUpperCase();
  return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
}

/**
 * Tappable conversation header title: opens Conversation Settings.
 * For 1:1 DMs, shows a single presence dot on the avatar (no duplicate "Online" text).
 */
function ConversationHeaderTitle(props: {
  readonly name: string;
  readonly presence: TeamRelayPresenceStatus | null;
  readonly picture: string | undefined;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const [failed, setFailed] = useState<string>();
  const dotClass = props.presence === null ? null : PRESENCE_DOT_CLASS[props.presence];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ name: props.name }}, open conversation settings`}
      onPress={props.onPress}
      className="flex-row items-center gap-2 active:opacity-70"
    >
      {props.presence === null ? null : (
        <View className="relative h-7 w-7 items-center justify-center rounded-full bg-subtle">
          <Text className="font-t3-semibold text-xs text-foreground">{initialsOf(props.name)}</Text>
          {props.picture && props.picture !== failed ? (
            <Image
              source={{ uri: props.picture }}
              className="absolute h-7 w-7 rounded-full"
              onError={() => setFailed(props.picture)}
            />
          ) : null}
          {dotClass === null ? null : (
            <View
              className={cn(
                "absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full border-2 border-background",
                dotClass,
              )}
            />
          )}
        </View>
      )}
      <Text numberOfLines={1} className="max-w-52 font-t3-semibold text-base text-foreground">
        {props.name}
      </Text>
    </Pressable>
  );
}

const titleRenderer = (props: Parameters<typeof ConversationHeaderTitle>[0]) => () => (
  <ConversationHeaderTitle {...props} />
);

/**
 * The conversation's bar. The Huddle button will be the first of `actions`, left of "⋯".
 * Android draws `titleContent` in its bar; iOS ignores it, so the native title is set beside it.
 */
export function MessagingConversationBar(props: {
  readonly title: string;
  readonly presence: TeamRelayPresenceStatus | null;
  /** The other person's photo in a 1:1 DM. */
  readonly picture?: string | undefined;
  readonly inThread: boolean;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const goBack = () => navigation.goBack();
  if (props.inThread) {
    return (
      <AppBar title={gt({ context: "screen title, one message thread" })`Thread`} onBack={goBack} />
    );
  }
  const titleProps = {
    name: props.title,
    presence: props.presence,
    picture: props.picture,
    onPress: props.onOpenSettings,
  };
  return (
    <>
      <AppBar
        title={props.title}
        titleContent={<ConversationHeaderTitle {...titleProps} />}
        onBack={goBack}
        actions={[
          {
            accessibilityLabel: gt`Conversation settings`,
            icon: "ellipsis",
            onPress: props.onOpenSettings,
          },
        ]}
      />
      {Platform.OS === "ios" ? (
        <NativeStackScreenOptions
          options={{ headerTitle: titleRenderer(titleProps) }}
          optionsVersion={[props.title, props.presence, props.picture]}
        />
      ) : null}
    </>
  );
}

/** "Alice is typing…" pinned directly above the composer; hidden when nobody is typing. */
export function TypingStrip(props: {
  readonly live: TeamRelayLiveState | null;
  readonly overview: TeamRelayChatOverview;
}) {
  const gt = useGT();
  const [now, setNow] = useState(() => Date.now());
  const next = nextTypingExpiry(props.live?.typing, now);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Each typer lapses a few seconds after their last keystroke arrived.
  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [next]);

  const typers = typingPeople(props.live?.typing, props.overview.people, props.overview.me, now);
  if (typers.length === 0) return null;
  const name = (index: number) => displayName(typers[index]!, props.overview.people);
  const label =
    typers.length === 1
      ? gt`${{ name: name(0) }} is typing…`
      : typers.length === 2
        ? gt`${{ first: name(0) }} and ${{ second: name(1) }} are typing…`
        : gt`${plural(
            { count: typers.length },
            {
              one: part`${{ count: typers.length }} person is typing…`,
              other: part`${{ count: typers.length }} people are typing…`,
            },
          )}`;

  return (
    <View className="px-4 pt-1.5">
      <Text
        numberOfLines={1}
        accessibilityLiveRegion="polite"
        className="text-xs text-foreground-muted"
      >
        {label}
      </Text>
    </View>
  );
}
