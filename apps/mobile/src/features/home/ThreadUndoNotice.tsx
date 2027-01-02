import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { type ReactNode, use, useEffect, useRef, useState } from "react";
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
import { usePageKeyboardHeight } from "../keyboard/usePageKeyboardHeight";
import { workspaceSearchBottomClearance } from "../layout/workspace/workspace-tabs-state";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { StoreUpdateToast } from "../app-store/StoreUpdateToast";
import { ActiveBuildsPill } from "./ActiveBuildsPill";
import { FabTopContext } from "./FabScrollContext";
import { HostPressurePill, type OpenThread } from "./HostPressurePill";
import {
  dismissThreadUndoNotice,
  readThreadUndoNotice,
  registerUndoNoticeList,
  useThreadUndoNotice,
} from "./thread-undo-notice";

/**
 * The bottom notice slot: an undo while one is offered, then the machine load pill, then a store
 * update.
 * `onClearanceChange` reports how far above the bottom a list must end to stay clear of the
 * pill. The brief undo notice keeps what was reserved, so the list does not jump around it.
 */
export function ThreadUndoNotice(props: {
  readonly visible: boolean;
  readonly onOpenThread: OpenThread;
  readonly onClearanceChange: (clearance: number) => void;
  /** Shown in place of the load pill and undo toast while selecting threads. */
  readonly selectionBar?: ReactNode;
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
  const keyboardHeight = usePageKeyboardHeight();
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
        ? // The compact workspace zeroes `insets.bottom` for its content; the clearance has the real one.
          Math.min(32, rootMetrics?.safeArea.bottom ?? insets.bottom)
        : 16
      : 8;
  // Replacing a notice must also cancel the native gesture tracking the old one.
  const [instance, setInstance] = useState({ notice, key: 0 });
  const buildsHeight = useRef(0);
  // Kept while the undo notice stands in for the pill; cleared once the slot is empty.
  const pillHeight = useRef<number | null>(null);
  if (instance.notice !== notice) setInstance({ notice, key: instance.key + 1 });
  const hasSelectionBar = props.selectionBar !== undefined && props.selectionBar !== null;
  const showsNotice = props.visible && !hasSelectionBar;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells screens beside the list that the module-level notice already shows here
  useEffect(() => (showsNotice ? registerUndoNoticeList() : undefined), [showsNotice]);
  if (!props.visible) return null;
  const foldedResting =
    rootMetrics?.hasHinge &&
    rootMetrics.horizontalSizeClass === "compact" &&
    // Without the rail the tabs run along the bottom, where level with them means behind them.
    rootMetrics.verticalBarEdge !== "none" &&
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
    const noticeHeight = measuredHeight ?? pillHeight.current ?? 0;
    const height = hasSelectionBar ? noticeHeight : buildsHeight.current + noticeHeight;
    props.onClearanceChange(height ? bottom + height + 8 : 0);
  };
  const reportPillHeight = (height: number) => {
    pillHeight.current = height;
    reportClearance();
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
            : notice.action === "MovedToCaptain"
              ? gt`Moved to captain`
              : notice.action === "RemovedFromCaptain"
                ? gt`Removed from captain`
                : gt`Unpinned thread`;
  return (
    <View
      collapsable={false}
      className="absolute z-[100]"
      style={{ bottom, ...horizontalInsets }}
      pointerEvents="box-none"
      // The whole slot moves above the keyboard, even when neither pill resizes.
      onLayout={(event) =>
        reportClearance(hasSelectionBar ? event.nativeEvent.layout.height : undefined)
      }
    >
      {!hasSelectionBar && (
        <View
          onLayout={(event) => {
            buildsHeight.current = event.nativeEvent.layout.height;
            reportClearance();
          }}
        >
          <ActiveBuildsPill onOpenThread={props.onOpenThread} />
        </View>
      )}
      <View
        key={hasSelectionBar ? "selection-bar" : instance.key}
        pointerEvents="box-none"
        onLayout={(event) => {
          const height = event.nativeEvent.layout.height;
          if (hasSelectionBar) return;
          if (height === 0) pillHeight.current = null;
          reportClearance();
        }}
      >
        {hasSelectionBar ? (
          props.selectionBar
        ) : notice === null ? (
          <HostPressurePill
            onOpenThread={props.onOpenThread}
            onCollapsedHeightChange={reportPillHeight}
            fallback={<StoreUpdateToast onCollapsedHeightChange={reportPillHeight} />}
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
      </View>
    </View>
  );
}
