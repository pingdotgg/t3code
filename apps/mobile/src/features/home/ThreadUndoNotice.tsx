import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { type ReactNode, use, useRef, useState } from "react";
import { useKeyboardState } from "react-native-keyboard-controller";
import { Platform, View } from "react-native";
import { part, plural, useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Toast } from "../../components/ui/Toast";
import {
  useDeviceType,
  useDuoBottomBarInset,
  useNativeLayoutMetrics,
  useNativeColumnLayoutMetrics,
} from "../../native/native-layout-metrics";
import { workspaceSearchBottomClearance } from "../layout/workspace/workspace-tabs-state";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { FabTopContext } from "./FabScrollContext";
import { HostPressurePill, type OpenThread } from "./HostPressurePill";
import {
  dismissThreadUndoNotice,
  readThreadUndoNotice,
  useThreadUndoNotice,
} from "./thread-undo-notice";

const DOCK_GAP = 8;

/**
 * The bottom notice slot: an undo while one is offered, otherwise the machine load pill, above
 * an optional docked bar. `onClearanceChange` reports how far above the bottom a list must end
 * to stay clear of them. The brief undo notice keeps what was reserved, so the list does not
 * jump around it.
 */
export function ThreadUndoNotice(props: {
  readonly visible: boolean;
  readonly onOpenThread: OpenThread;
  readonly onClearanceChange: (clearance: number) => void;
  /** Shown in place of the load pill, undo toast and dock while selecting threads. */
  readonly selectionBar?: ReactNode;
  readonly dock?: ReactNode;
}) {
  const gt = useGT();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const notice = useThreadUndoNotice();
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const rootMetrics = useNativeLayoutMetrics();
  const workspace = useWorkspaceTabControls();
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const deviceType = useDeviceType();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const fabTop = use(FabTopContext);
  const horizontalInsets =
    Platform.OS === "ios"
      ? deviceType === "phone"
        ? { left: 29, right: 23 }
        : { left: 20, right: 20 }
      : { left: 12, right: 12 };
  // The Duo's native tab pill extends above the 48-point toolbar reservation.
  const workspacePadding =
    useDuoBottomBarInset() === undefined
      ? deviceType === "phone" && keyboardHeight === 0
        ? Math.min(32, insets.bottom)
        : 16
      : 8;
  // Replacing a notice must also cancel the native gesture tracking the old one.
  const [instance, setInstance] = useState({ notice, key: 0 });
  // Kept while the undo notice stands in for the pill; cleared once the slot is empty.
  const pillHeight = useRef<number | null>(null);
  const dockHeight = useRef(0);
  if (instance.notice !== notice) setInstance({ notice, key: instance.key + 1 });
  if (!props.visible) return null;
  const hasSelectionBar = props.selectionBar !== undefined && props.selectionBar !== null;
  const hasDock = !hasSelectionBar && props.dock !== undefined && props.dock !== null;
  const foldedResting =
    rootMetrics?.hasHinge &&
    rootMetrics.horizontalSizeClass === "compact" &&
    threadsTab?.searchMode === "resting";
  const bottom =
    Platform.OS === "ios"
      ? foldedResting
        ? // Sit level with the rail's tab pill, which floats inside the bottom safe area.
          Math.max(
            rootMetrics.bottomBarInset ?? rootMetrics.safeArea.bottom + 8,
            keyboardHeight + 8,
          )
        : rootMetrics?.hasHinge && rootMetrics.verticalBarEdge !== "none"
          ? // The column's safe area already includes UIKit's search toolbar in this posture.
            workspaceSearchBottomClearance({
              bottomInset: rootMetrics.safeArea.bottom,
              bottomBarInset: rootMetrics.bottomBarInset,
              keyboardHeight,
            }) -
            16 +
            8
          : Math.max(
              insets.bottom,
              columnMetrics?.safeArea.bottom ?? 0,
              (workspace?.bottomClearance ?? 0) - workspacePadding,
            ) + 8
      : floatingTabsEnabled && keyboardHeight === 0
        ? Math.max(insets.bottom + 12, workspace?.bottomClearance ?? 0)
        : Math.max(insets.bottom, fabTop ?? 0) + 12;
  const reportClearance = (measuredHeight?: number) => {
    const height = measuredHeight ?? pillHeight.current;
    const dock = hasDock ? dockHeight.current : 0;
    const stacked = (height ?? 0) + (height !== null && dock > 0 ? DOCK_GAP : 0) + dock;
    props.onClearanceChange(stacked === 0 ? 0 : bottom + stacked + 8);
  };
  const noticeCount = notice?.count ?? 1;
  const undoMessage =
    notice === null
      ? ""
      : noticeCount > 1
        ? notice.action === "Settled"
          ? gt`${plural(
              { count: noticeCount },
              {
                one: part`Settled ${{ count: noticeCount }} thread`,
                other: part`Settled ${{ count: noticeCount }} threads`,
              },
            )}`
          : notice.action === "Snoozed"
            ? gt`${plural(
                { count: noticeCount },
                {
                  one: part`Snoozed ${{ count: noticeCount }} thread`,
                  other: part`Snoozed ${{ count: noticeCount }} threads`,
                },
              )}`
            : gt`${plural(
                { count: noticeCount },
                {
                  one: part`Unpinned ${{ count: noticeCount }} thread`,
                  other: part`Unpinned ${{ count: noticeCount }} threads`,
                },
              )}`
        : notice.action === "Settled"
          ? gt`Settled thread`
          : notice.action === "Snoozed"
            ? gt`Snoozed thread`
            : gt`Unpinned thread`;
  return (
    <View
      key={hasSelectionBar ? "selection-bar" : instance.key}
      collapsable={false}
      className="absolute z-[100]"
      style={{ bottom, ...horizontalInsets }}
      pointerEvents="box-none"
      // Also fires when the slot moves, such as above the keyboard, so the clearance follows it.
      onLayout={(event) => {
        const height = event.nativeEvent.layout.height;
        if (hasSelectionBar) {
          reportClearance(height > 0 ? height : undefined);
          return;
        }
        if (height <= (hasDock ? DOCK_GAP + dockHeight.current : 0)) pillHeight.current = null;
        reportClearance();
      }}
    >
      {hasSelectionBar ? (
        props.selectionBar
      ) : notice === null ? (
        <HostPressurePill
          onOpenThread={props.onOpenThread}
          onCollapsedHeightChange={(height) => {
            pillHeight.current = height;
            reportClearance();
          }}
        />
      ) : (
        <Toast
          message={undoMessage}
          action={{
            label: gt`Undo`,
            onPress: () => {
              void notice.undo();
            },
          }}
          dismissMode="swipe"
          onDismiss={() => {
            // A newer action can replace the notice while the swipe is animating out.
            if (readThreadUndoNotice() === notice) dismissThreadUndoNotice();
          }}
        />
      )}
      {hasDock ? (
        <View
          style={{ marginTop: DOCK_GAP }}
          onLayout={(event) => {
            dockHeight.current = event.nativeEvent.layout.height;
            reportClearance();
          }}
        >
          {props.dock}
        </View>
      ) : null}
    </View>
  );
}
