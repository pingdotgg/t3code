import type { MenuAction, MenuView } from "@react-native-menu/menu";
import type { ComponentProps, ReactNode } from "react";
import type { AccessibilityProps } from "react-native";

export type MenuActionsProp = readonly MenuAction[] | (() => readonly MenuAction[]);

export type MenuProps = Omit<
  ComponentProps<typeof MenuView>,
  "actions" | "children" | "themeVariant"
> &
  Pick<AccessibilityProps, "accessible" | "accessibilityLabel" | "accessibilityRole"> & {
    readonly actions: MenuActionsProp;
    readonly children: ReactNode;
    readonly className?: string;
  };
