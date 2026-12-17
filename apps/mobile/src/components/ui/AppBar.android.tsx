import { useGT } from "gt-react-native";
import { type RefObject, use, useRef, useState } from "react";
import { Keyboard, type TextInputInstance, View } from "react-native";
import { useHardwareBack } from "../../lib/backHandler";
import { useToolbarLayout } from "./useToolbarLayout";
import { BottomSheetContext } from "./BottomSheetContext";
import { RoutedFormSheetContext } from "./RoutedFormSheetContext";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useSidebarToggle } from "../../features/layout/useSidebarToggle";
import { useAdaptiveWorkspaceLayout } from "../../features/layout/adaptive-workspace-context";
import { InspectorCloseContext } from "../../features/layout/inspector-bar-store";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { AndroidHeaderIconButton, AndroidScreenHeader } from "./AndroidScreenHeader.android";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { SymbolView } from "./AppSymbol";
import { AppText } from "./AppText";
import { ScreenHeaderButton } from "./ScreenHeaderButton.android";
import { Button } from "./Button";
import { SearchField } from "./SearchField";
import { findAppBarMenuItem, menuActionsFromAppBarItems } from "./menuActionItems";
import type {
  AppBarAction,
  AppBarMenu,
  AppBarMenuItem,
  AppBarProps,
  AppBarSearch,
} from "./AppBar.types";
import { useHasWorkspaceAppBar, WorkspaceAppBar } from "./WorkspaceAppBar.android";

export const listSearchMode = "collapsible";

function selectMenuItem(items: ReadonlyArray<AppBarMenuItem>, id: string) {
  const action = findAppBarMenuItem(items, id);
  if (action && !action.disabled) action.onPress();
}

interface SearchState {
  readonly searching: boolean;
  readonly open: () => void;
  readonly close: () => void;
  readonly inputRef: RefObject<TextInputInstance | null>;
}

export function AppBar(barProps: AppBarProps) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const props = {
    ...barProps,
    onBack:
      barProps.onBack ??
      (layout.usesSplitView ? barProps.backInSplitView?.onPress : barProps.onBackToList),
  };
  return props.search ? (
    <SearchableAppBar {...props} search={props.search} />
  ) : (
    <AppBarView {...props} />
  );
}

// Only a bar with search registers for hardware back: its focus check needs a navigation
// context, and sheet headers such as Arrange threads render outside one.
function SearchableAppBar(props: AppBarProps & { readonly search: AppBarSearch }) {
  const { search } = props;
  const [searchOpen, setSearchOpen] = useState(false);
  const localInputRef = useRef<TextInputInstance>(null);
  const inputRef = search.inputRef ?? localInputRef;
  const inline = search.mode === "inline";
  const controlled = search.active !== undefined;
  const searching =
    inline || (controlled ? search.active === true : searchOpen || search.value.length > 0);
  const open = () => {
    if (!controlled) setSearchOpen(true);
    search.onOpen?.();
    inputRef.current?.focus();
  };
  const close = () => {
    if (!controlled) {
      search.onChangeText("");
      setSearchOpen(false);
      Keyboard.dismiss();
    }
    search.onClose?.();
  };
  useHardwareBack(searching && !inline && !controlled, () => {
    close();
    return true;
  });
  return <AppBarView {...props} searchState={{ searching, open, close, inputRef }} />;
}

function AppBarView(props: AppBarProps & { readonly searchState?: SearchState }) {
  const gt = useGT();
  const { search, searchState } = props;
  const inFormSheet = use(RoutedFormSheetContext);
  const { height, paddingTop, paddingBottom } = useToolbarLayout(props.sheet || inFormSheet);
  const { themeVariables } = useAppearancePreferences();
  const inWorkspace = useHasWorkspaceAppBar();
  const sidebarToggle = useSidebarToggle();
  const closeInspector = use(InspectorCloseContext);
  // A bottom sheet owns the pull at its top, so refresh needs a button there.
  const inBottomSheet = use(BottomSheetContext);
  const inline = search?.mode === "inline";
  const searching = searchState?.searching === true;
  const allActions = props.refresh
    ? [
        ...(props.actions ?? []),
        { ...props.refresh, icon: "arrow.clockwise" as const, overflowOnly: !inBottomSheet },
      ]
    : (props.actions ?? []);
  const pinnedActions = allActions.filter((action) => action.pinOutsideDuoMore === true);
  const actions = allActions.filter((action) => action.pinOutsideDuoMore !== true);
  const openSearch = () => searchState?.open();
  const closeSearch = () => searchState?.close();

  const searchLabel = search?.accessibilityLabel ?? search?.placeholder ?? "";
  const searchField =
    search && searchState ? (
      <SearchField
        inputRef={searchState.inputRef}
        accessibilityLabel={searchLabel}
        clearAccessibilityLabel={search.clearAccessibilityLabel ?? gt`Clear search`}
        placeholder={
          search.compactToolbar
            ? (search.compactPlaceholder ?? search.placeholder)
            : search.placeholder
        }
        value={search.value}
        onChangeText={search.onChangeText}
        onSubmit={search.onSubmit}
        onClear={search.onClear}
        autoFocus={!inline}
      />
    ) : null;

  if (inWorkspace) {
    const menu = props.menus?.[0];
    const icon = typeof menu?.icon === "string" ? menu.icon : menu?.icon.android;
    return (
      <WorkspaceAppBar
        title={props.title}
        titleContent={props.titleContent}
        search={
          search
            ? {
                accessibilityLabel: searchLabel,
                active: searching,
                field: searchField,
                onOpen: openSearch,
                onClose: closeSearch,
              }
            : undefined
        }
        filter={
          menu
            ? {
                accessibilityLabel: menu.accessibilityLabel ?? menu.title,
                customized: icon?.endsWith(".fill") === true,
                actions: menuActionsFromAppBarItems(menu.items),
                onSelect: (id) => selectMenuItem(menu.items, id),
              }
            : undefined
        }
      />
    );
  }

  const titleMenu = props.titleMenu?.items;
  const titleContent = titleMenu?.length ? (
    <AndroidAnchoredMenu
      // The popup retains its submenu until the available actions or their date change.
      key={titleMenu
        .flatMap((item) =>
          "items" in item ? [item.id, ...item.items.map((choice) => choice.id)] : item.id,
        )
        .join("/")}
      accessibilityLabel={[props.title, props.subtitle].filter(Boolean).join(", ")}
      actions={menuActionsFromAppBarItems(titleMenu)}
      onPressAction={({ nativeEvent }) => selectMenuItem(titleMenu, nativeEvent.event)}
    >
      <View className="flex-row items-center gap-1.5">
        <AppText textRole="title" numberOfLines={1} className="shrink text-header-foreground">
          {props.title}
        </AppText>
        <SymbolView name="chevron.down" size={12} tintColorClassName="accent-icon-muted" />
      </View>
      {props.subtitle ? (
        <AppText
          textRole="label"
          numberOfLines={1}
          className={props.subtitleAccent ? "text-primary-text" : "text-foreground-muted"}
        >
          {props.subtitle}
        </AppText>
      ) : null}
    </AndroidAnchoredMenu>
  ) : (
    props.titleContent
  );
  const allMenus = props.menus ?? [];
  const pinnedMenus = allMenus.filter((menu) => menu.pinOutsideDuoMore === true);
  const trailingMenus = allMenus.filter((menu) => menu.pinOutsideDuoMore !== true);
  const renderMenu = (menu: AppBarMenu) => (
    <AndroidAnchoredMenu
      key={menu.title}
      actions={menuActionsFromAppBarItems(menu.items)}
      title={menu.status ?? menu.title}
      onPressAction={({ nativeEvent }) => selectMenuItem(menu.items, nativeEvent.event)}
    >
      {(open) => (
        <ScreenHeaderButton
          accessibilityLabel={menu.accessibilityLabel ?? menu.title}
          icon={menu.icon}
          tintColor={menu.tintColor}
          onPress={open}
        />
      )}
    </AndroidAnchoredMenu>
  );
  const renderPinnedAction = (action: AppBarAction) => {
    const key = action.id ?? action.accessibilityLabel;
    return action.loading ? (
      <View
        key={key}
        accessibilityLabel={action.accessibilityLabel}
        className="size-12 items-center justify-center"
      >
        <AppActivityIndicator
          color={action.tintColor}
          colorClassName={action.tintColor !== undefined ? undefined : "accent-header-foreground"}
        />
      </View>
    ) : (
      <AndroidHeaderIconButton
        key={key}
        accessibilityLabel={action.accessibilityLabel}
        disabled={action.disabled}
        selected={action.selected}
        tintColor={action.tintColor}
        icon={action.icon}
        iconScale={action.iconScale}
        onPress={action.onPress}
      />
    );
  };
  const pinnedMenuView = pinnedMenus.map(renderMenu);
  const menuView = trailingMenus.map(renderMenu);
  const pinnedControls =
    pinnedActions.length || pinnedMenuView.length ? (
      <>
        {pinnedActions.map(renderPinnedAction)}
        {pinnedMenuView}
      </>
    ) : undefined;
  const confirmButton = props.confirm ? (
    <View className="self-center">
      <Button
        label={props.confirm.label}
        tone="text"
        loading={props.confirm.loading}
        disabled={props.confirm.disabled}
        onPress={props.confirm.onPress}
      />
    </View>
  ) : null;
  const options =
    props.embedded || props.sheet ? null : (
      <NativeStackScreenOptions
        options={{
          ...(props.matchSearchSurface
            ? { contentStyle: { backgroundColor: themeVariables["--color-header"] } }
            : undefined),
          headerShown: false,
          title: props.title,
        }}
        optionsVersion={props.optionsVersion}
      />
    );
  const header = (
    <AndroidScreenHeader
      title={props.title}
      titleContent={titleContent}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      onBack={props.onClose ? undefined : props.onBack}
      leading={
        (props.onClose ? (
          <AndroidHeaderIconButton
            accessibilityLabel={props.closeAccessibilityLabel ?? gt`Close`}
            icon="xmark"
            onPress={props.onClose}
          />
        ) : undefined) ??
        props.leading ??
        // Only a real button: any leading content takes the bar's navigation slot.
        (sidebarToggle && !props.sheet ? (
          <AndroidHeaderIconButton
            accessibilityLabel={sidebarToggle.accessibilityLabel}
            icon={sidebarToggle.icon}
            onPress={sidebarToggle.onPress}
          />
        ) : undefined)
      }
      embedded={props.sheet}
      hideBottomBorder={props.hideBottomBorder}
      pinnedActions={pinnedControls}
      actions={
        search && !inline
          ? [
              {
                accessibilityLabel: searchLabel,
                icon: "magnifyingglass",
                onPress: openSearch,
              },
              ...actions,
            ]
          : actions
      }
      trailing={
        menuView.length || props.trailing || props.confirm || closeInspector ? (
          <>
            {menuView}
            {props.trailing}
            {confirmButton}
            {closeInspector ? (
              <AndroidHeaderIconButton
                accessibilityLabel={gt`Close inspector`}
                icon="xmark"
                onPress={closeInspector}
              />
            ) : null}
          </>
        ) : undefined
      }
    />
  );
  if (!search) {
    return (
      <>
        {options}
        {header}
      </>
    );
  }
  const hasLeadingSearchControl = Boolean(!inline || props.onClose || props.onBack);
  const hasTrailingSearchControl = Boolean(
    (inBottomSheet && props.refresh) ||
    pinnedMenuView.length ||
    menuView.length ||
    (inline && confirmButton),
  );
  return (
    <>
      {options}
      {searching ? (
        <View
          className="border-b border-header-border bg-header"
          // Match Material TopAppBar's 4dp icon inset on sides with an action button; pad bare field sides to 16dp.
          style={{
            paddingTop,
            paddingBottom,
            paddingStart: hasLeadingSearchControl ? 4 : 16,
            paddingEnd: hasTrailingSearchControl ? 4 : 16,
            borderBottomWidth: props.hideBottomBorder ? 0 : undefined,
          }}
        >
          <View className="flex-row items-center gap-1" style={{ height }}>
            {inline ? (
              props.onClose ? (
                <ScreenHeaderButton
                  accessibilityLabel={props.closeAccessibilityLabel ?? gt`Close`}
                  icon="xmark"
                  onPress={props.onClose}
                />
              ) : props.onBack ? (
                <ScreenHeaderButton
                  accessibilityLabel={gt`Navigate up`}
                  icon="arrow.left"
                  onPress={props.onBack}
                />
              ) : null
            ) : (
              <ScreenHeaderButton
                accessibilityLabel={search.closeAccessibilityLabel ?? gt`Close search`}
                icon="arrow.left"
                onPress={closeSearch}
              />
            )}
            {searchField}
            {inBottomSheet && props.refresh ? (
              <ScreenHeaderButton
                accessibilityLabel={props.refresh.accessibilityLabel}
                disabled={props.refresh.disabled}
                icon="arrow.clockwise"
                onPress={props.refresh.onPress}
              />
            ) : null}
            {pinnedMenuView}
            {menuView}
            {inline ? confirmButton : null}
          </View>
        </View>
      ) : (
        header
      )}
    </>
  );
}
