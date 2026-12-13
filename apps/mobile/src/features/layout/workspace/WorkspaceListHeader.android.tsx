import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { useIsFocused, useNavigation, useNavigationState } from "@react-navigation/native";
import { BackHandler, Keyboard, StatusBar, type TextInputInstance } from "react-native";

import { useEnvironmentIdentification } from "../../../state/environmentIdentification";
import { AppBar } from "../../../components/ui/AppBar";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { WorkspaceBrandTitle } from "./WorkspaceBrandTitle";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  const gt = useGT();
  const { artworkStage } = useEnvironmentIdentification();
  const isFocused = useIsFocused();
  const navigation = useNavigation();
  const workspace = useWorkspaceTabControls();
  const threadsSelected = useWorkspaceTabsSelector((state) => state.selectedTab === "threads");
  const isTabActive = workspace?.isTabActive;
  const homeFocused = useNavigationState((state) => state.routes[state.index]?.name === "Home");
  const listFocused = homeFocused && (workspace === null || threadsSelected === true);
  const connectionState = useWorkspaceConnectionState();
  const { search, sidebar } = props;
  const onSearchQueryChange = search.onChangeText;
  const searchInputRef = useRef<TextInputInstance>(null);
  const searchHistory = useThreadSearchHistory(
    (query) => {
      onSearchQueryChange(query);
      searchInputRef.current?.focus();
    },
    () => onSearchQueryChange(""),
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const searching = searchOpen || search.value.length > 0;
  const openSearch = () => {
    sidebar?.onRequestVisibility();
    setSearchOpen(true);
    return true;
  };
  useHardwareKeyboardCommand("focusSearch", openSearch);

  const closeSearch = () => {
    searchHistory.remember(search.value);
    onSearchQueryChange("");
    setSearchOpen(false);
    Keyboard.dismiss();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to BackHandler while searching to close search on Android back
  useEffect(() => {
    if (!searching || !listFocused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // Frozen Home screens can keep effects alive after a detail route opens.
      const state = navigation.getState();
      if (
        !state ||
        state.routes[state.index]?.name !== "Home" ||
        isTabActive?.("threads") === false
      )
        return false;
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else closeSearch();
      return true;
    });
    return () => subscription.remove();
  }, [closeSearch, searching, listFocused, navigation, isTabActive]);

  return (
    <>
      {artworkStage && isFocused ? <StatusBar barStyle="light-content" /> : null}
      <AppBar
        title="T3 Code"
        titleContent={
          <WorkspaceBrandTitle
            accessibilityLabel={props.accessibilityLabel}
            onOpenEnvironments={props.onOpenEnvironments}
          />
        }
        search={{
          inputRef: searchInputRef,
          value: search.value,
          onChangeText: onSearchQueryChange,
          placeholder: search.placeholder,
          accessibilityLabel: search.accessibilityLabel,
          active: searching,
          onOpen: openSearch,
          onClose: closeSearch,
          onSubmit: () => searchHistory.remember(search.value),
          onClear: () => searchHistory.remember(search.value),
        }}
        menus={
          connectionState.hasConnections
            ? [
                {
                  title: gt`Filter threads`,
                  icon: workspaceListFilterIcon(props.filter.customized),
                  items: [
                    ...props.filter.items,
                    ...(searchHistory.menu
                      ? [
                          {
                            id: "search-history",
                            title: searchHistory.menu.title,
                            items: searchHistory.menu.items,
                          },
                        ]
                      : []),
                  ],
                  renderActionIcon: props.filter.renderActionIcon,
                },
              ]
            : undefined
        }
      />
    </>
  );
}
