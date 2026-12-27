import { Pressable, View } from "react-native";
import { type AppSymbolName, SymbolView } from "./AppSymbol";
import { AppText } from "./AppText";

export interface AttentionButtonConfig {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly count: number;
  readonly onPress: () => void;
}

export function SidebarAttentionButton({ toggle }: { toggle: AttentionButtonConfig }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={toggle.accessibilityLabel}
      onPress={toggle.onPress}
      className="size-11 items-center justify-center"
    >
      <SymbolView name={toggle.icon} size={22} tintColorClassName="accent-header-foreground" />
      <View className="absolute right-0 top-0 min-w-4 items-center rounded-full bg-primary px-1">
        <AppText
          maxFontSizeMultiplier={1.2}
          className="font-t3-medium text-[11px] leading-4 text-primary-foreground"
        >
          {toggle.count > 99 ? "99+" : toggle.count}
        </AppText>
      </View>
    </Pressable>
  );
}
