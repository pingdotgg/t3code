import { useUiTranslation } from "../../lib/useUiTranslation";

import { Box, Icon, IconButton, RNHostView } from "@expo/ui/jetpack-compose";
import { semantics, size } from "@expo/ui/jetpack-compose/modifiers";
import type { MenuAction } from "@react-native-menu/menu";
import {
  createContext,
  use,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Pressable, View } from "react-native";

import type { AppSymbolName } from "./AppSymbol";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { AndroidHeaderIconButton } from "./AndroidScreenHeader.android";
import { AppText } from "./AppText";
import { NativeAppBar } from "./NativeAppBar.android";
import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { useControlTheme } from "./useControlTheme";
import { useToolbarLayout } from "./useToolbarLayout";

const SEARCH_ICON = require("../../../assets/icons/search.xml");
const FILTER_ICON = require("../../../assets/icons/filter.xml");
const FILTER_FILLED_ICON = require("../../../assets/icons/filter-filled.xml");
// Material TopAppBar: 48dp icon buttons, the last one 4dp from the end.
const ACTION_SIZE = 48;
const ACTION_END_INSET = 4;

export interface WorkspaceAppBarAction {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly selected?: boolean;
}

export interface WorkspaceAppBarProps {
  readonly title: string;
  readonly titleContent?: ReactNode;
  readonly actions?: ReadonlyArray<WorkspaceAppBarAction>;
  readonly trailing?: ReactNode;
  readonly search?: {
    readonly accessibilityLabel: string;
    readonly active: boolean;
    readonly field: ReactNode;
    readonly trailing?: ReactNode;
    readonly onOpen: () => void;
    readonly onClose: () => void;
  };
  /** Stays trailing while searching, so it never moves and still narrows the results. */
  readonly filter?: {
    readonly accessibilityLabel: string;
    readonly customized: boolean;
    readonly actions: MenuAction[];
    readonly onSelect: (id: string) => void;
  };
}

function createWorkspaceAppBarStore() {
  let owner: object | null = null;
  let content: WorkspaceAppBarProps | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get: () => content,
    set: (nextOwner: object, next: WorkspaceAppBarProps) => {
      owner = nextOwner;
      content = next;
      emit();
    },
    clear: (previousOwner: object) => {
      if (owner !== previousOwner) return;
      owner = null;
      content = null;
      emit();
    },
  };
}

const WorkspaceAppBarStoreContext = createContext<ReturnType<
  typeof createWorkspaceAppBarStore
> | null>(null);

/**
 * Hosts one app bar above a set of workspace tab panes, so a tab switch swaps the bar's contents
 * instead of mounting a Compose bar per pane. The shown tab projects its contents into it.
 */
export function WorkspaceAppBarScope(props: {
  readonly children: ReactNode;
  /** Off, panes draw their own bars; the children keep their place so toggling keeps their state. */
  readonly enabled?: boolean;
}) {
  const [store] = useState(createWorkspaceAppBarStore);
  const enabled = props.enabled ?? true;
  return (
    <WorkspaceAppBarStoreContext value={enabled ? store : null}>
      {enabled ? <WorkspaceAppBarHost /> : null}
      {props.children}
    </WorkspaceAppBarStoreContext>
  );
}

function WorkspaceAppBarHost() {
  const store = use(WorkspaceAppBarStoreContext)!;
  const content = useSyncExternalStore(store.subscribe, store.get, store.get);
  return <WorkspaceAppBarView {...(content ?? { title: "" })} />;
}

export function useHasWorkspaceAppBar() {
  return use(WorkspaceAppBarStoreContext) !== null;
}

/** Shows a tab's header in the enclosing scope's bar, or inline outside one. */
export function WorkspaceAppBar(props: WorkspaceAppBarProps) {
  const store = use(WorkspaceAppBarStoreContext);
  const [owner] = useState(() => ({}));
  // A retained tab stays mounted while hidden and still re-renders, so only the shown tab writes.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- projects this tab's header into the out-of-tree workspace bar after every commit
  useLayoutEffect(() => {
    if (tabActive) store?.set(owner, props);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the workspace bar when this tab hides or unmounts
  useLayoutEffect(
    () => (store && tabActive ? () => store.clear(owner) : undefined),
    [store, owner, tabActive],
  );
  return store ? null : <WorkspaceAppBarView {...props} />;
}

/**
 * Every tab draws the same bar, so a switch only changes its contents. The actions are Compose nodes
 * and the title host keeps one height: React Native content hosted in Compose lags Compose's layout
 * by a frame whenever its size changes, which showed as the filter jumping between tabs.
 */
function WorkspaceAppBarView(props: WorkspaceAppBarProps) {
  const t = useUiTranslation();

  const { search, filter } = props;
  const searching = search?.active === true;
  const { colors } = useControlTheme();
  const tint = colors["--color-header-foreground"];
  const { height, paddingTop, paddingBottom } = useToolbarLayout();
  const { iconSize } = useAndroidControlSizing();
  const filterMenu = filter ? (
    <AndroidAnchoredMenu
      actions={filter.actions}
      onPressAction={({ nativeEvent }) => filter.onSelect(nativeEvent.event)}
    >
      {(open) =>
        searching ? (
          <AndroidHeaderIconButton
            accessibilityLabel={filter.accessibilityLabel}
            icon={
              filter.customized
                ? "line.3.horizontal.decrease.circle.fill"
                : "line.3.horizontal.decrease.circle"
            }
            onPress={open}
          />
        ) : (
          // The bar draws the icon; this takes the touch so the menu can anchor to the slot.
          <Pressable
            accessibilityLabel={filter.accessibilityLabel}
            accessibilityRole="button"
            android_ripple={{ borderless: true, radius: ACTION_SIZE / 2 }}
            onPress={open}
            style={{ width: ACTION_SIZE, height: ACTION_SIZE }}
          />
        )
      }
    </AndroidAnchoredMenu>
  ) : null;
  const inlineActions = props.actions ?? [];
  return (
    <View className="bg-header" style={{ paddingTop, paddingBottom }}>
      {searching ? (
        <View
          className="flex-row items-center gap-1"
          style={{
            height,
            paddingStart: ACTION_END_INSET,
            paddingEnd: filterMenu ? ACTION_END_INSET : 16,
          }}
        >
          <AndroidHeaderIconButton
            accessibilityLabel={t("Close search")}
            icon="arrow.left"
            onPress={search.onClose}
          />
          {search.field}
          {search.trailing}
          {filterMenu}
        </View>
      ) : (
        <View>
          <NativeAppBar
            actions={props.trailing ? <View collapsable={false}>{props.trailing}</View> : undefined}
            title={
              <RNHostView matchContents={{ vertical: true }}>
                <View collapsable={false} className="justify-center" style={{ height }}>
                  {props.titleContent ?? (
                    <AppText
                      textRole="title"
                      numberOfLines={1}
                      className="font-t3-medium text-header-foreground"
                    >
                      {props.title}
                    </AppText>
                  )}
                </View>
              </RNHostView>
            }
            // Keep every slot's host node present: Expo UI applies child inserts/removals a frame
            // before sibling prop updates, and rendering Box when absent avoids a disabled button node.
            nativeActions={
              <>
                <Box
                  contentAlignment="center"
                  modifiers={[size(search ? ACTION_SIZE : 0, ACTION_SIZE)]}
                >
                  {search ? (
                    <IconButton
                      enabled
                      onClick={search.onOpen}
                      modifiers={[
                        size(ACTION_SIZE, ACTION_SIZE),
                        semantics({ contentDescription: search.accessibilityLabel }),
                      ]}
                    >
                      <Icon source={SEARCH_ICON} size={iconSize} tint={tint} />
                    </IconButton>
                  ) : null}
                </Box>
                {inlineActions.length > 0 ? (
                  <RNHostView matchContents>
                    <View collapsable={false} className="flex-row items-center">
                      {inlineActions.map((action) => (
                        <AndroidHeaderIconButton
                          key={action.accessibilityLabel}
                          accessibilityLabel={action.accessibilityLabel}
                          icon={action.icon}
                          disabled={action.disabled}
                          selected={action.selected}
                          onPress={action.onPress}
                        />
                      ))}
                    </View>
                  </RNHostView>
                ) : null}
                <Box
                  contentAlignment="center"
                  modifiers={[size(filter ? ACTION_SIZE : 0, ACTION_SIZE)]}
                >
                  <Icon
                    source={filter?.customized ? FILTER_FILLED_ICON : FILTER_ICON}
                    size={iconSize}
                    tint={filter ? tint : "transparent"}
                  />
                </Box>
              </>
            }
          />
          {filter ? (
            <View
              className="absolute"
              style={{ right: ACTION_END_INSET, top: (height - ACTION_SIZE) / 2 }}
            >
              {filterMenu}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
