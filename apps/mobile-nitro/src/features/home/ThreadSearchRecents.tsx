import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** What an open, empty search shows instead of the thread list: recent searches, newest first. */
export function ThreadSearchRecents(props: {
  readonly searches: ReadonlyArray<string>;
  readonly onSelect: (query: string) => void;
  readonly onClear: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const horizontalPadding = Platform.OS === "ios" ? 30 : 20;
  return (
    <ScrollView layout={{ flex: 1 }}>
      <ScrollViewContent layout={{ paddingTop: 8, paddingBottom: 24 }}>
        {props.searches.map((query) => (
          <Pressable key={query} onPress={() => props.onSelect(query)}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                minHeight: 38,
                paddingLeft: horizontalPadding,
                paddingRight: horizontalPadding,
              }}
            >
              <Text
                fontSize={16}
                fontWeight="medium"
                color={theme.foreground}
                numberOfLines={1}
                layout={{ flex: 1 }}
              >
                {query}
              </Text>
              <Icon
                name={Platform.OS === "ios" ? "arrow.up.left" : "arrow.turn.left.up"}
                size={15}
                color={theme.secondary}
                opacity={0.6}
              />
            </View>
          </Pressable>
        ))}
        <View
          layout={{
            marginTop: 8,
            paddingLeft: horizontalPadding,
            paddingRight: horizontalPadding,
            alignItems: "flex-start",
          }}
        >
          <Pressable onPress={props.onClear} layout={{ paddingTop: 8, paddingBottom: 8 }}>
            <Text fontSize={15} color={theme.secondary} style={{ opacity: 0.75 }}>
              {m(msg("Clear search history"))}
            </Text>
          </Pressable>
        </View>
      </ScrollViewContent>
    </ScrollView>
  );
}
