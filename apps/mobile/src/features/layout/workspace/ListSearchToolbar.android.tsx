import { useGT } from "gt-react-native";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { useNavigation } from "@react-navigation/native";

import { useEffect } from "react";
import { BackHandler, Keyboard } from "react-native";
import { AndroidHeaderMenuButton } from "../../../components/ui/AndroidScreenHeader.android";
import { AndroidScopeFilters } from "../../../components/ui/AndroidScopeFilters.android";
import { AppBar } from "../../../components/ui/AppBar";
import { appBarMenuItemsFromActions } from "../../../components/ui/menuActionItems";
import { WorkspaceConnectionTitle } from "../../home/WorkspaceConnectionTitle";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { WorkspaceBrandTitle } from "./WorkspaceBrandTitle";
import type { SharedSlotTab } from "./navigation-tab-order";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import type { PullRequestFilterMenu } from "../../pull-requests/PullRequestListFilters";
import { openSettings } from "../../settings/settings-navigation";
import { useOpenPullRequestReference } from "../../pull-requests/useOpenPullRequestReference";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";

/** Pull request and issue search share the thread list's Android header. */
export function ListSearchToolbar(props: {
  readonly tab: SharedSlotTab;
  readonly filters?: PullRequestFilterMenu | null;
  readonly onRequestVisibility?: () => void;
}) {
  const gt = useGT();
  const t = useUiTranslation();

  const navigation = useNavigation();
  const selectTab = useSelectWorkspaceTab();
  const { filters, tab: section } = props;
  const workspace = useWorkspaceTabControls()!;
  const { dispatch, getScrollOffset, recordScrollOffset, isTabActive } = workspace;
  const { onRequestVisibility } = props;
  const tab = useWorkspaceTabsSelector((state) => state.tabs[section])!;
  const searching = tab.searchMode !== "resting";
  const openPullRequestReference = useOpenPullRequestReference();
  const openSearch = () => {
    onRequestVisibility?.();
    dispatch({
      type: "scroll",
      tab: section,
      offset: getScrollOffset(section),
    });
    dispatch({ type: "search", tab: section });
    return true;
  };
  useHardwareKeyboardCommand("focusSearch", openSearch);
  const closeSearch = () => {
    Keyboard.dismiss();
    recordScrollOffset(section, tab.searchEntryOffset);
    dispatch({ type: "cancel", tab: section });
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to BackHandler while searching to close the list search on Android back
  useEffect(() => {
    if (!searching) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // Frozen Home screens stay mounted under a detail route or another tab,
      // so back only applies while this list is in front.
      const state = navigation.getState();
      if (!state || state.routes[state.index]?.name !== "Home" || !isTabActive(section))
        return false;
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else closeSearch();
      return true;
    });
    return () => subscription.remove();
  }, [searching, closeSearch, navigation, isTabActive, section]);
  const openEnvironments = () => openSettings(navigation, "SettingsEnvironments");
  const manageEnvironments = {
    id: "manage-environments",
    title: t("Manage environments"),
    icon: "desktopcomputer",
    onPress: openEnvironments,
  };
  const settingsItem = {
    id: "settings",
    title: gt`Settings`,
    icon: "gearshape" as const,
    onPress: () => selectTab("settings"),
  };
  const scope = filters?.scope;
  const scopeFilters = (compact: boolean) =>
    scope && <AndroidScopeFilters {...scope} compact={compact} pill onSelect={filters.onSelect} />;
  const more = (
    <AndroidHeaderMenuButton
      menu={{
        title: t("More actions"),
        icon: "ellipsis",
        items: [
          ...(filters?.sortAction
            ? appBarMenuItemsFromActions([filters.sortAction], filters.onSelect)
            : []),
          ...(filters?.sortAction || scope ? [manageEnvironments] : []),
          settingsItem,
        ],
      }}
    />
  );
  return (
    <AppBar
      title={scope ? t("Pull requests") : "T3 Code"}
      titleContent={
        scope ? (
          <WorkspaceConnectionTitle grow keepBrand brand={scopeFilters(false)} />
        ) : (
          <WorkspaceBrandTitle
            accessibilityLabel={
              section === "issues" ? t("T3 Code, Issues") : t("T3 Code, Pull requests")
            }
            onOpenEnvironments={openEnvironments}
          />
        )
      }
      search={{
        value: tab.query,
        onChangeText: (query) => dispatch({ type: "query", tab: section, query }),
        onSubmit: () => {
          if (section === "pullRequests" && openPullRequestReference(tab.query))
            dispatch({ type: "query", tab: section, query: "" });
        },
        placeholder: section === "issues" ? t("Search issues") : t("Search pull requests"),
        active: searching,
        onOpen: openSearch,
        onClose: closeSearch,
        trailing: more ? (
          <>
            {scopeFilters(true)}
            {more}
          </>
        ) : (
          scopeFilters(true)
        ),
      }}
      trailing={more}
      menus={
        filters && !filters.sortAction
          ? [
              {
                title: section === "issues" ? t("Filter issues") : t("Filter pull requests"),
                icon: filters.customized
                  ? "line.3.horizontal.decrease.circle.fill"
                  : "line.3.horizontal.decrease.circle",
                items: appBarMenuItemsFromActions(filters.actions, filters.onSelect),
              },
            ]
          : undefined
      }
    />
  );
}
