import { useGT } from "gt-react-native";
import { useState } from "react";
import { useWindowDimensions } from "react-native";

import { shouldUseSearchableScopeSheet } from "../../features/home/android-environment-picker";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { AndroidFilterBar, AndroidFilterButton } from "./AndroidFilterBar.android";
import { AndroidSearchableScopeSheet } from "./AndroidSearchableScopeSheet.android";
import type { AppSymbolName } from "./AppSymbol";
import type { MenuProps } from "./Menu.types";

export interface AndroidScopeFilter {
  readonly title: string;
  readonly label: string;
  readonly accessibilityValue?: string;
  readonly active: boolean;
  readonly selectionIcon?: AppSymbolName;
  readonly actions: MenuProps["actions"];
  readonly selectionMode?: "single" | "multiple";
}

export function AndroidScopeFilters(props: {
  readonly environment: AndroidScopeFilter;
  readonly project?: AndroidScopeFilter;
  readonly onSelect: (id: string) => void;
  readonly compact?: boolean;
  readonly pill?: boolean;
}) {
  const { width, fontScale } = useWindowDimensions();
  const compact = props.compact || width < 380 || fontScale >= 1.5;
  return (
    <AndroidFilterBar>
      <ScopeFilterMenu
        filter={props.environment}
        icon={compact ? "desktopcomputer" : undefined}
        pill={props.pill}
        onSelect={props.onSelect}
      />
      {props.project ? (
        <ScopeFilterMenu
          filter={props.project}
          icon={compact ? "folder" : undefined}
          pill={props.pill}
          onSelect={props.onSelect}
        />
      ) : null}
    </AndroidFilterBar>
  );
}

function ScopeFilterMenu(props: {
  readonly filter: AndroidScopeFilter;
  readonly onSelect: (id: string) => void;
  readonly icon?: AppSymbolName;
  readonly pill?: boolean;
}) {
  const gt = useGT();
  const { filter } = props;
  const [sheetOpen, setSheetOpen] = useState(false);
  const visibleActions = filter.actions.filter(
    (action) => !(action.attributes?.hidden ?? false) && !(action.subactions?.length ?? 0),
  );
  const useSheet =
    filter.selectionMode === "single" && shouldUseSearchableScopeSheet(visibleActions.length);
  const accessibilityValue = filter.accessibilityValue ?? filter.label;

  if (useSheet) {
    return (
      <>
        <AndroidFilterButton
          label={filter.label}
          accessibilityLabel={filter.title}
          accessibilityValue={accessibilityValue}
          active={filter.active}
          expanded={sheetOpen}
          icon={props.icon}
          selectionIcon={filter.selectionIcon}
          pill={props.pill}
          onPress={() => setSheetOpen(true)}
        />
        {sheetOpen ? (
          <AndroidSearchableScopeSheet
            title={filter.title}
            searchPlaceholder={gt`Search environments`}
            searchAccessibilityLabel={gt`Search environments`}
            emptyTitle={gt`No matching environments`}
            options={visibleActions.map((action) => ({
              id: action.id ?? action.title,
              title: action.title,
              subtitle: action.subtitle,
              selected: action.state === "on",
              disabled: action.attributes?.disabled,
            }))}
            onSelect={props.onSelect}
            onClose={() => setSheetOpen(false)}
          />
        ) : null}
      </>
    );
  }

  return (
    <AndroidAnchoredMenu
      className="min-w-0 max-w-full shrink"
      title={filter.title}
      actions={filter.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      {(open, expanded) => (
        <AndroidFilterButton
          label={filter.label}
          accessibilityLabel={filter.title}
          accessibilityValue={accessibilityValue}
          active={filter.active}
          expanded={expanded}
          icon={props.icon}
          selectionIcon={filter.selectionIcon}
          pill={props.pill}
          onPress={open}
        />
      )}
    </AndroidAnchoredMenu>
  );
}
