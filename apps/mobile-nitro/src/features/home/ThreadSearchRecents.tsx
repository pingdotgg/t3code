import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";

/** What an open, empty search shows instead of the thread list: recent searches, newest first. */
export function ThreadSearchRecents(props: {
  readonly searches: ReadonlyArray<string>;
  /** In the sidebar it takes the drawer's gutter and muted colour, like the rows it replaces. */
  readonly sidebarPane: boolean;
  readonly onSelect: (query: string) => void;
  readonly onClear: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  // UIKit insets a scroll view under the bar only once its content overflows, and a few recent
  // searches never do, so on iOS the rows clear the search field themselves.
  const insets = useSafeArea("top", "left", "right");
  const ios = Platform.OS === "ios";
  const horizontalPadding = ios && !props.sidebarPane ? 30 : 20;
  const color = props.sidebarPane ? theme.drawerForegroundMuted : theme.secondary;
  return (
    <ScrollView
      layout={{ flex: 1 }}
      {...(ios ? { contentInsetAdjustmentBehavior: "never" as const } : {})}
    >
      <ScrollViewContent
        layout={{
          paddingTop: (ios ? insets.top : 0) + 8,
          paddingLeft: insets.left,
          paddingRight: insets.right,
          paddingBottom: 24,
        }}
      >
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
              <Text fontSize={16} color={color} numberOfLines={1} layout={{ flex: 1 }}>
                {query}
              </Text>
              {ios ? <Icon name="arrow.up.left" size={14} color={color} opacity={0.6} /> : null}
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
          <Pressable onPress={props.onClear} layout={{ paddingTop: 6, paddingBottom: 10 }}>
            <Text fontSize={15} color={color} style={{ opacity: 0.75 }}>
              {m(msg("Clear search history"))}
            </Text>
          </Pressable>
        </View>
      </ScrollViewContent>
    </ScrollView>
  );
}
