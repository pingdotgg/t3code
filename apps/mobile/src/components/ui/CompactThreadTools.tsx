import { useIsFocused } from "@react-navigation/native";
import { GlassView } from "expo-glass-effect";
import { Pressable, View } from "react-native";
import type { AppBarTool } from "./AppBar.types";
import { Menu } from "./Menu";
import { SymbolView } from "./AppSymbol";
import { menuActionsFromAppBarItems, findAppBarMenuItem } from "./menuActionItems";
import { useControlTheme } from "./useControlTheme";

const target = { width: 48, height: 44, alignItems: "center", justifyContent: "center" } as const;

export function CompactThreadTools({
  tools,
  placement,
}: {
  readonly tools: readonly AppBarTool[];
  readonly placement: {
    readonly top: number;
    readonly edge: "left" | "right";
    readonly inset: number;
  };
}) {
  const focused = useIsFocused();
  const { colors } = useControlTheme();
  if (!focused) return null;
  // The screen content is inset from the rail. Align with UIKit's Back button inside that inset.
  const offset = 24 - placement.inset;
  return (
    <GlassView
      style={{
        position: "absolute",
        ...(placement.edge === "right" ? { right: offset } : { left: offset }),
        top: placement.top,
        width: 48,
        borderRadius: 24,
        zIndex: 1,
        overflow: "hidden",
      }}
    >
      {tools.map((tool) => {
        const icon = (
          <SymbolView name={tool.icon} tintColor={colors["--color-foreground"]} size={24} />
        );
        return "items" in tool ? (
          <Menu
            key={tool.title}
            accessibilityLabel={tool.title}
            accessibilityRole="button"
            style={target}
            actions={menuActionsFromAppBarItems(tool.items)}
            onPressAction={({ nativeEvent }) =>
              findAppBarMenuItem(tool.items, nativeEvent.event)?.onPress()
            }
          >
            <View pointerEvents="none" style={target}>
              {icon}
            </View>
          </Menu>
        ) : (
          <Pressable
            key={tool.accessibilityLabel}
            accessibilityRole="button"
            accessibilityLabel={tool.accessibilityLabel}
            disabled={tool.disabled}
            onPress={tool.onPress}
            style={target}
          >
            {icon}
          </Pressable>
        );
      })}
    </GlassView>
  );
}
