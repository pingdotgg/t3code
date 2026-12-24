import { useGT, useMessages } from "gt-react-native";
import { use, useEffect, useRef } from "react";
import type { SearchBarCommands } from "react-native-screens";

import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { getConnectionAwareBrandHeaderOptions } from "./brand-header-options";
import { createWorkspaceListHeaderItems } from "./workspace-list-header-items";
import { useWorkspaceTabControls } from "./WorkspaceTabsContext";
import { useRememberThreadSearch } from "../../home/useThreadSearchHistory";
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
  const lastNativeQueryRef = useRef(search.value);
  const rememberSearch = useRememberThreadSearch();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes externally selected recent searches into the native UISearchBar
  useEffect(() => {
    if (search.value === lastNativeQueryRef.current) return;
    lastNativeQueryRef.current = search.value;
    searchBarRef.current?.setText(search.value);
  }, [search.value]);
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- UIKit empties the field of a list hidden under Settings without an event, so its text is put back when the list returns
  useEffect(() => {
    if (tabActive && lastNativeQueryRef.current) {
      searchBarRef.current?.setText(lastNativeQueryRef.current);
    }
  }, [tabActive]);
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
      items: props.filter.items,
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
          onFocus: () => search.onActiveChange?.(true),
          onBlur: () => {
            if (lastNativeQueryRef.current.trim().length === 0) search.onActiveChange?.(false);
          },
          onCancelButtonPress: () => {
            rememberSearch(search.value);
            lastNativeQueryRef.current = "";
            search.onChangeText("");
            search.onActiveChange?.(false);
          },
          onChangeText: (event) => {
            lastNativeQueryRef.current = event.nativeEvent.text;
            search.onChangeText(event.nativeEvent.text);
          },
          onSearchButtonPress: () => rememberSearch(search.value),
        },
        unstable_headerRightItems: () => items,
      }}
    />
  );
}
