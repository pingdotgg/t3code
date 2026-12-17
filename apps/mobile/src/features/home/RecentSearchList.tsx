import { useGT } from "gt-react-native";
import {
  I18nManager,
  Platform,
  Pressable,
  ScrollView,
  type Insets,
  type StyleProp,
  type ViewStyle,
  View,
} from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export function RecentSearchList(props: {
  readonly queries: ReadonlyArray<string>;
  readonly onSelect: (query: string) => void;
  readonly onClear: () => void;
  readonly surface?: "screen" | "drawer";
  readonly contentInset?: Insets;
  readonly automaticallyAdjustsScrollIndicatorInsets?: boolean;
  readonly contentInsetAdjustmentBehavior?: "automatic" | "never";
  readonly contentContainerStyle?: StyleProp<ViewStyle>;
  readonly horizontalPadding?: number;
}) {
  const gt = useGT();
  const horizontalPadding =
    props.horizontalPadding ?? (Platform.OS === "ios" && props.surface !== "drawer" ? 30 : 20);

  return (
    <View
      className={cn(
        "absolute inset-0 z-10",
        props.surface === "drawer" ? "bg-drawer" : "bg-screen",
      )}
    >
      <ScrollView
        style={{ flex: 1 }}
        accessibilityLabel={gt`Recent searches`}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        automaticallyAdjustsScrollIndicatorInsets={props.automaticallyAdjustsScrollIndicatorInsets}
        contentInsetAdjustmentBehavior={props.contentInsetAdjustmentBehavior}
        contentInset={props.contentInset}
        contentContainerStyle={props.contentContainerStyle}
      >
        {props.queries.map((query) => (
          <Pressable
            key={query}
            accessibilityRole="button"
            accessibilityLabel={query}
            onPress={() => props.onSelect(query)}
            className="active:bg-surface-hover"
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
                "flex-1",
                props.surface === "drawer" ? "text-drawer-foreground" : "text-foreground",
              )}
              style={{ fontSize: 17, lineHeight: 22 }}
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
            onPress={props.onClear}
            className="self-start py-2 active:opacity-60"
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
      </ScrollView>
    </View>
  );
}
