import { useGT } from "gt-react-native";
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

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { AndroidHeaderIconButton } from "./AndroidScreenHeader.android";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { useToolbarLayout } from "./useToolbarLayout";

// Material TopAppBar: 48dp icon buttons, the last one 4dp from the end.
const ACTION_SIZE = 48;
const ACTION_END_INSET = 4;

export interface WorkspaceAppBarProps {
  readonly title: string;
  readonly titleContent?: ReactNode;
  readonly search?: {
    readonly accessibilityLabel: string;
    readonly active: boolean;
    readonly field: ReactNode;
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

function sameWorkspaceAppBarProps(
  previous: WorkspaceAppBarProps | null,
  next: WorkspaceAppBarProps,
): boolean {
  if (previous === null) return false;
  if (previous.title !== next.title || previous.titleContent !== next.titleContent) return false;
  const prevSearch = previous.search;
  const nextSearch = next.search;
  if (prevSearch !== nextSearch) {
    if (
      !prevSearch ||
      !nextSearch ||
      prevSearch.accessibilityLabel !== nextSearch.accessibilityLabel ||
      prevSearch.active !== nextSearch.active ||
      prevSearch.field !== nextSearch.field ||
      prevSearch.onOpen !== nextSearch.onOpen ||
      prevSearch.onClose !== nextSearch.onClose
    ) {
      return false;
    }
  }
  const prevFilter = previous.filter;
  const nextFilter = next.filter;
  if (prevFilter !== nextFilter) {
    if (
      !prevFilter ||
      !nextFilter ||
      prevFilter.accessibilityLabel !== nextFilter.accessibilityLabel ||
      prevFilter.customized !== nextFilter.customized ||
      prevFilter.actions !== nextFilter.actions ||
      prevFilter.onSelect !== nextFilter.onSelect
    ) {
      return false;
    }
  }
  return true;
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
      if (owner === nextOwner && sameWorkspaceAppBarProps(content, next)) return;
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
 * Hosts one app bar above the workspace panes. The shown tab projects its contents into it.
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

function WorkspaceAction(props: {
  readonly accessibilityLabel: string;
  readonly icon: AppSymbolName;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      android_ripple={{ borderless: true, radius: 20 }}
      className="items-center justify-center"
      onPress={props.onPress}
      style={{ width: ACTION_SIZE, height: ACTION_SIZE }}
    >
      <SymbolView
        name={props.icon}
        size={24}
        tintColorClassName="accent-header-foreground"
        type="monochrome"
      />
    </Pressable>
  );
}

function WorkspaceAppBarView(props: WorkspaceAppBarProps) {
  const gt = useGT();
  const { search, filter } = props;
  const searching = search?.active === true;
  const { height, paddingTop, paddingBottom } = useToolbarLayout();
  const FilterButton = searching ? AndroidHeaderIconButton : WorkspaceAction;
  const filterMenu = filter ? (
    <AndroidAnchoredMenu
      actions={filter.actions}
      onPressAction={({ nativeEvent }) => filter.onSelect(nativeEvent.event)}
    >
      {(open) => (
        <FilterButton
          accessibilityLabel={filter.accessibilityLabel}
          icon={
            filter.customized
              ? "line.3.horizontal.decrease.circle.fill"
              : "line.3.horizontal.decrease.circle"
          }
          onPress={open}
        />
      )}
    </AndroidAnchoredMenu>
  ) : null;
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
            accessibilityLabel={gt`Close search`}
            icon="arrow.left"
            onPress={search.onClose}
          />
          {search.field}
          {filterMenu}
        </View>
      ) : (
        <View
          className="flex-row items-center"
          style={{ height, paddingStart: 16, paddingEnd: ACTION_END_INSET }}
        >
          <View className="min-w-0 flex-1 justify-center" style={{ height: ACTION_SIZE }}>
            {props.titleContent ?? (
              <AppText textRole="title" numberOfLines={1} className="text-header-foreground">
                {props.title}
              </AppText>
            )}
          </View>
          {/* Both slots stay reserved as tabs change, even when one has no action. */}
          <View style={{ width: ACTION_SIZE }}>
            {search ? (
              <WorkspaceAction
                accessibilityLabel={search.accessibilityLabel}
                icon="magnifyingglass"
                onPress={search.onOpen}
              />
            ) : null}
          </View>
          <View style={{ width: ACTION_SIZE }}>{filterMenu}</View>
        </View>
      )}
    </View>
  );
}
