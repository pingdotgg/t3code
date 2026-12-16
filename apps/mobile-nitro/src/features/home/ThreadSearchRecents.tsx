import { msg } from "gt-i18n";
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
  return (
    <ScrollView layout={{ flex: 1 }}>
      <ScrollViewContent layout={{ paddingTop: 12, paddingBottom: 24 }}>
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingLeft: 20,
            paddingRight: 8,
            minHeight: 40,
          }}
        >
          <Text fontSize={15} color={theme.secondary}>
            {m(msg("Recent searches"))}
          </Text>
          <Pressable
            onPress={props.onClear}
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8 }}
          >
            <Text fontSize={15} color={theme.secondary}>
              {m(msg("Clear"))}
            </Text>
          </Pressable>
        </View>
        {props.searches.map((query) => (
          <Pressable key={query} onPress={() => props.onSelect(query)}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 16,
                minHeight: 52,
                paddingLeft: 20,
                paddingRight: 20,
              }}
            >
              <Icon name="clock" size={20} color={theme.secondary} />
              <Text fontSize={17} color={theme.foreground} numberOfLines={1} layout={{ flex: 1 }}>
                {query}
              </Text>
            </View>
          </Pressable>
        ))}
      </ScrollViewContent>
    </ScrollView>
  );
}
