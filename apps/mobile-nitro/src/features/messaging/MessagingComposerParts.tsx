import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import { displayName } from "@t3tools/client-runtime/state/team-relay-messaging";
import type { MessagingFormatAction } from "@t3tools/client-runtime/state/team-relay-messaging-formatting";
import { nextTypingExpiry, typingPeople } from "@t3tools/client-runtime/state/team-relay-presence";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Bold, italic, strikethrough and code block have no Android icon in this app, so they are drawn. */
const FORMAT_BUTTONS: ReadonlyArray<
  { readonly id: MessagingFormatAction } & ({ readonly glyph: string } | { readonly icon: string })
> = [
  { id: "bold", glyph: "B" },
  { id: "italic", glyph: "I" },
  { id: "strike", glyph: "S" },
  { id: "code", icon: "chevron.left.forwardslash.chevron.right" },
  { id: "link", icon: "link" },
  { id: "bulletList", icon: "list.bullet" },
  { id: "numberedList", icon: "list.number" },
  { id: "codeBlock", glyph: "{ }" },
];

export function FormatRow(props: {
  readonly canMention: boolean;
  readonly onMention: () => void;
  readonly onFormat: (action: MessagingFormatAction) => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
      {props.canMention ? (
        <Pressable
          onPress={props.onMention}
          layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}
          style={{ background: theme.subtle, cornerRadius: 8 }}
        >
          <Text fontSize={13} color={theme.secondary}>
            {"@"}
          </Text>
        </Pressable>
      ) : null}
      {FORMAT_BUTTONS.map((item) => (
        <Pressable
          key={item.id}
          onPress={() => props.onFormat(item.id)}
          layout={{ paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}
          style={{ background: theme.subtle, cornerRadius: 8 }}
        >
          {"icon" in item ? (
            <Icon name={item.icon} size={15} color={theme.secondary} />
          ) : (
            <Text
              fontSize={13}
              fontWeight={item.id === "bold" ? "semibold" : "regular"}
              color={theme.secondary}
            >
              {item.glyph}
            </Text>
          )}
        </Pressable>
      ))}
    </View>
  );
}

export function TypingStrip(props: {
  readonly live: TeamRelayLiveState | null;
  readonly overview: TeamRelayChatOverview;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [now, setNow] = useState(() => Date.now());
  const next = nextTypingExpiry(props.live?.typing, now);
  // Each typer lapses a few seconds after their last keystroke arrived.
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
      ? m(msg`${{ name: name(0) }} is typing…`)
      : typers.length === 2
        ? m(msg`${{ first: name(0) }} and ${{ second: name(1) }} are typing…`)
        : m(
            msg`${plural(
              { count: typers.length },
              {
                one: part`${{ count: typers.length }} person is typing…`,
                other: part`${{ count: typers.length }} people are typing…`,
              },
            )}`,
          );

  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }}>
      <Text fontSize={12} color={theme.muted}>
        {label}
      </Text>
    </View>
  );
}
