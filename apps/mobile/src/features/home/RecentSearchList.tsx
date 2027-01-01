import { recentSearchesDismissed } from "@t3tools/client-runtime/search-query-history";
import { useGT } from "gt-react-native";
import { useState } from "react";
import {
  I18nManager,
  Platform,
  Pressable,
  type Insets,
  type StyleProp,
  type ViewStyle,
  View,
} from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useThreadSearchHistory } from "./useThreadSearchHistory";

export function RecentSearchList(props: {
  readonly active: boolean;
  readonly hasQuery: boolean;
  readonly onSelect: (query: string) => void;
  readonly surface?: "screen" | "drawer";
  readonly contentInset?: Insets;
  readonly contentInsetAdjustmentBehavior?: "automatic" | "never";
  readonly contentContainerStyle?: StyleProp<ViewStyle>;
}) {
  const gt = useGT();
  const { queries, clear } = useThreadSearchHistory();
  // Kept here so a change renders this alone, not the thread list behind it.
  const [wasDismissed, setDismissed] = useState(false);
  const dismissed = recentSearchesDismissed(wasDismissed, props);
  if (dismissed !== wasDismissed) setDismissed(dismissed);
  if (!props.active || dismissed || queries.length === 0) return null;

  const horizontalPadding = Platform.OS === "ios" && props.surface !== "drawer" ? 30 : 20;
  // Android paints the drawer with the screen color, so only other drawers need thread-hover.
  const pressedClassName =
    props.surface === "drawer" && Platform.OS !== "android"
      ? "active:bg-thread-hover"
      : "active:bg-row-hover";

  return (
    <View
      accessibilityViewIsModal
      className={cn(
        "absolute inset-0 z-10",
        props.surface === "drawer" ? "bg-drawer" : "bg-screen",
      )}
    >
      <NativeScrollView
        style={{ flex: 1 }}
        accessibilityLabel={gt`Recent searches`}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="none"
        showsVerticalScrollIndicator={false}
        contentInsetAdjustmentBehavior={props.contentInsetAdjustmentBehavior}
        contentInset={props.contentInset}
        contentContainerStyle={props.contentContainerStyle}
      >
        {queries.map((query) => (
          <Pressable
            key={query}
            accessibilityRole="button"
            accessibilityLabel={query}
            onPress={() => props.onSelect(query)}
            className={pressedClassName}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 38,
              paddingHorizontal: horizontalPadding,
            }}
          >
            <AppText
              numberOfLines={1}
              className={cn(
                "flex-1 text-base",
                props.surface === "drawer"
                  ? "text-drawer-foreground-muted"
                  : "text-foreground-muted",
              )}
            >
              {query}
            </AppText>
            <View
              style={{
                opacity: 0.6,
                ...(I18nManager.isRTL ? { transform: [{ scaleX: -1 }] } : undefined),
              }}
            >
              <SymbolView
                name="arrow.up.left"
                size={Platform.OS === "ios" ? 14 : 16}
                tintColorClassName="accent-icon"
              />
            </View>
          </Pressable>
        ))}
        <View style={{ marginTop: 8, paddingHorizontal: horizontalPadding }}>
          <Pressable
            accessibilityRole="button"
            onPress={clear}
            hitSlop={{ top: 8, bottom: 12, left: 8, right: 16 }}
            className="self-start py-1.5 active:opacity-60"
          >
            <AppText
              className={cn(
                props.surface === "drawer"
                  ? "text-drawer-foreground-muted"
                  : "text-foreground-muted",
              )}
              style={{ fontSize: 15, lineHeight: 20, opacity: 0.75 }}
            >
              {gt`Clear search history`}
            </AppText>
          </Pressable>
        </View>
      </NativeScrollView>
    </View>
  );
}
