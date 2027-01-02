import type { MenuAction } from "@react-native-menu/menu";

// MenuView's iOS bridge treats an omitted imageColor as transparent.
export function withMenuActionIconColors(
  actions: MenuAction[],
  colors: {
    readonly icon: MenuAction["imageColor"];
    readonly destructiveIcon: MenuAction["imageColor"];
  },
): MenuAction[] {
  // A list without icons is passed on as it is, so rows that share one do not each copy it.
  if (!actions.some((action) => action.image || action.subactions)) return actions;
  return actions.map((action) => ({
    ...action,
    ...(action.image
      ? {
          imageColor:
            action.imageColor ??
            (action.attributes?.destructive ? colors.destructiveIcon : colors.icon),
        }
      : {}),
    ...(action.subactions
      ? { subactions: withMenuActionIconColors(action.subactions, colors) }
      : {}),
  }));
}
