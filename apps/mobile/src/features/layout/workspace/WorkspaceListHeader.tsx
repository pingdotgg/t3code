import { useGT, useMessages } from "gt-react-native";
import { useRef } from "react";
import type { SearchBarCommands } from "react-native-screens";

import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { getConnectionAwareBrandHeaderOptions } from "./brand-header-options";
import { createWorkspaceListHeaderItems } from "./workspace-list-header-items";
import { useWorkspaceTabControls } from "./WorkspaceTabsContext";
import { useThreadSearchHistory } from "../../home/useThreadSearchHistory";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  return props.sidebar ? <SidebarColumnHeader {...props} sidebar={props.sidebar} /> : null;
}

function SidebarColumnHeader(
  props: WorkspaceListHeaderProps & {
    readonly sidebar: NonNullable<WorkspaceListHeaderProps["sidebar"]>;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const deviceType = useDeviceType();
  const workspace = useWorkspaceTabControls();
  const { search, sidebar } = props;
  const searchBarRef = useRef<SearchBarCommands>(null);
  const searchHistory = useThreadSearchHistory(
    (query) => {
      searchBarRef.current?.setText(query);
      search.onChangeText(query);
      searchBarRef.current?.focus();
    },
    () => {
      searchBarRef.current?.setText("");
      search.onChangeText("");
    },
  );
  useHardwareKeyboardCommand("focusSearch", () => {
    const focus = () => searchBarRef.current?.focus();
    if (!sidebar.visible) {
      sidebar.onRequestVisibility();
      // Focus once the revealed sidebar has slid in.
      setTimeout(focus, 240);
    } else {
      focus();
    }
    return true;
  });
  const items = createWorkspaceListHeaderItems({
    filter: {
      accessibilityLabel: gt`Filter threads`,
      icon: workspaceListFilterIcon(props.filter.customized),
      title: gt`Thread list options`,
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
    },
    // On iPad the sidebar hosts WorkspaceTabDock, which already has the Settings tab.
    onOpenSettings: deviceType === "pad" && workspace !== null ? undefined : props.onOpenSettings,
    resolve: m,
  });

  return (
    <NativeStackScreenOptions
      optionsVersion={[items, sidebar.width]}
      options={{
        ...getConnectionAwareBrandHeaderOptions({
          headerWidth: sidebar.width,
          trailingItemCount: items.length,
          onOpenEnvironments: props.onOpenEnvironments,
          fallbackTitleStyle: { fontSize: 18, fontWeight: "800" },
          resolve: m,
        }),
        headerSearchBarOptions: {
          ref: searchBarRef,
          autoCapitalize: "none",
          hideNavigationBar: false,
          hideWhenScrolling: false,
          obscureBackground: false,
          placeholder: search.placeholder,
          placement: "stacked",
          onCancelButtonPress: () => {
            searchHistory.remember(search.value);
            search.onChangeText("");
          },
          onChangeText: (event) => search.onChangeText(event.nativeEvent.text),
          onSearchButtonPress: () => searchHistory.remember(search.value),
        },
        unstable_headerRightItems: () => items,
      }}
    />
  );
}
