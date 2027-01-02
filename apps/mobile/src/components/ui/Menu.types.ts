import type { MenuView } from "@react-native-menu/menu";
import type { ComponentProps, ReactNode } from "react";
import type { ViewProps } from "react-native";

export type MenuProps = Omit<ComponentProps<typeof MenuView>, "children" | "themeVariant"> &
  Pick<
    ViewProps,
    | "accessible"
    | "accessibilityActions"
    | "accessibilityLabel"
    | "accessibilityRole"
    | "onAccessibilityAction"
  > & {
    readonly children: ReactNode;
    readonly className?: string;
    /**
     * What the menu acts on, for rows a list reuses. A new key closes an open menu, so its
     * actions cannot run on the row's next item.
     */
    readonly resetKey?: string;
  };
