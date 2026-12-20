import { View } from "react-native";

import { perfProbe } from "../../features/development/perf-probe-hooks";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { SymbolView } from "./AppSymbol";
import { AppText } from "./AppText";
import { Menu } from "./Menu";
import { findAppBarMenuItem, menuActionsFromAppBarItems } from "./menuActionItems";
import { Toolbar } from "./Toolbar";
import { useControlTheme } from "./useControlTheme";

import type { AppBarMenu, AppBarMenuItem, AppBarPillMenu } from "./AppBar.types";

function renderMenuItems(items: ReadonlyArray<AppBarMenuItem>) {
  const probe = perfProbe;
  return items.map((item) =>
    "items" in item ? (
      <Toolbar.Menu key={item.id} title={item.title} icon={item.icon} inline={item.inline}>
        {renderMenuItems(item.items)}
      </Toolbar.Menu>
    ) : (
      <Toolbar.MenuAction
        key={item.id}
        icon={item.icon}
        subtitle={item.subtitle}
        disabled={item.disabled}
        destructive={item.destructive}
        isOn={item.selected}
        onPress={
          probe
            ? () => {
                probe.menuAction();
                item.onPress();
              }
            : item.onPress
        }
      >
        {item.title}
      </Toolbar.MenuAction>
    ),
  );
}

function IosCustomHeaderMenuButton({ menu }: { readonly menu: AppBarMenu }) {
  const { themeAppearance } = useAppearancePreferences();
  const { colors } = useControlTheme();
  const dotColor =
    menu.statusDot === "active"
      ? themeAppearance === "dark"
        ? "#34d399"
        : "#059669"
      : colors["--color-icon-muted"];
  const accessibilityLabel = menu.status ? `${menu.title}, ${menu.status}` : menu.title;

  return (
    <Menu
      title={menu.status ?? menu.title}
      actions={menuActionsFromAppBarItems(menu.items)}
      onPressAction={({ nativeEvent }) => {
        const item = findAppBarMenuItem(menu.items, nativeEvent.event);
        if (item && !item.disabled) item.onPress();
      }}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        className="size-9 items-center justify-center"
      >
        <View className="relative items-center justify-center">
          {menu.customIcon ? (
            menu.customIcon({
              size: 20,
              color: colors["--color-header-foreground"],
            })
          ) : (
            <SymbolView name={menu.icon} size={20} tintColorClassName="accent-header-foreground" />
          )}
          {menu.statusDot !== undefined ? (
            <View
              style={{
                position: "absolute",
                top: -2,
                right: -3,
                width: 8,
                height: 8,
                borderRadius: 4,
                backgroundColor: dotColor,
                borderWidth: 1.5,
                borderColor: colors["--color-header"],
              }}
            />
          ) : null}
        </View>
      </View>
    </Menu>
  );
}

function IosHeaderPillMenuButton({ pill }: { readonly pill: AppBarPillMenu }) {
  const dotClass =
    pill.dotTone === "danger"
      ? "bg-danger-foreground"
      : pill.dotTone === "attention"
        ? "bg-warning-foreground"
        : pill.dotTone === "working"
          ? "bg-adaptive-emerald-600-400"
          : "bg-foreground/25";

  return (
    <Menu
      title={pill.title}
      actions={menuActionsFromAppBarItems(pill.items)}
      onPressAction={({ nativeEvent }) => {
        const item = findAppBarMenuItem(pill.items, nativeEvent.event);
        if (item && !item.disabled) item.onPress();
      }}
    >
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={pill.accessibilityLabel}
        className={
          NATIVE_LIQUID_GLASS_SUPPORTED
            ? "h-9 flex-row items-center gap-1.5 px-2.5"
            : "h-8 flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-thread-selected px-2.5"
        }
      >
        <View className={`size-1.5 shrink-0 rounded-full ${dotClass}`} />
        <AppText
          textRole="caption"
          numberOfLines={1}
          data-privacy="project"
          className="max-w-[96px] font-t3-medium text-header-foreground"
        >
          {pill.label}
        </AppText>
        {pill.badgeCount !== undefined && pill.badgeCount > 0 ? (
          <View
            className={`min-h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 py-0.5 ${
              pill.badgeDanger ? "bg-danger" : "bg-warning"
            }`}
          >
            <AppText
              textRole="caption"
              maxFontSizeMultiplier={1.2}
              className={`font-t3-semibold ${
                pill.badgeDanger ? "text-danger-foreground" : "text-warning-foreground"
              }`}
            >
              {pill.badgeCount > 99 ? "99+" : pill.badgeCount}
            </AppText>
          </View>
        ) : pill.badgeDanger ? (
          <View className="size-1.5 shrink-0 rounded-full bg-danger-foreground" />
        ) : null}
        <SymbolView name="chevron.down" size={10} tintColorClassName="accent-icon-muted" />
      </View>
    </Menu>
  );
}

export function createNativeHeaderPillMenu(pill: AppBarPillMenu) {
  return (
    <Toolbar.Custom key={`pill:${pill.title}`}>
      <IosHeaderPillMenuButton pill={pill} />
    </Toolbar.Custom>
  );
}

export function createNativeHeaderMenu(menu: AppBarMenu) {
  if (menu.customIcon !== undefined || menu.statusDot !== undefined) {
    return (
      <Toolbar.Custom key={menu.title}>
        <IosCustomHeaderMenuButton menu={menu} />
      </Toolbar.Custom>
    );
  }
  return (
    <Toolbar.Menu
      key={menu.title}
      title={menu.title}
      accessibilityLabel={menu.title}
      icon={typeof menu.icon === "string" ? menu.icon : menu.icon.ios}
      separateBackground={menu.separateBackground ?? true}
    >
      {menu.status ? <Toolbar.Label>{menu.status}</Toolbar.Label> : null}
      {renderMenuItems(menu.items)}
    </Toolbar.Menu>
  );
}
