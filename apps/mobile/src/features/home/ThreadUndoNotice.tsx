import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { use, useRef, useState } from "react";
import { useKeyboardState } from "react-native-keyboard-controller";
import { Platform, View } from "react-native";
import { useGT } from "gt-react-native";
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

/**
 * The bottom notice slot: an undo while one is offered, otherwise the machine load pill.
 * `onClearanceChange` reports how far above the bottom a list must end to stay clear of the
 * pill. The brief undo notice keeps what was reserved, so the list does not jump around it.
 */
export function ThreadUndoNotice(props: {
  readonly visible: boolean;
  readonly onOpenThread?: OpenThread;
  readonly onClearanceChange?: (clearance: number) => void;
  readonly bottom?: number;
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
        ? 32
        : 16
      : 8;
  // Replacing a notice must also cancel the native gesture tracking the old one.
  const [instance, setInstance] = useState({ notice, key: 0 });
  // Kept while the undo notice stands in for the pill; cleared once the slot is empty.
  const pillHeight = useRef<number | null>(null);
  if (instance.notice !== notice) setInstance({ notice, key: instance.key + 1 });
  if (!props.visible || (notice === null && props.onOpenThread === undefined)) return null;
  const foldedResting =
    rootMetrics?.hasHinge &&
    rootMetrics.horizontalSizeClass === "compact" &&
    threadsTab?.searchMode === "resting";
  const bottom =
    props.bottom !== undefined
      ? props.bottom
      : Platform.OS === "ios"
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
  const reportClearance = () =>
    props.onClearanceChange?.(pillHeight.current === null ? 0 : bottom + pillHeight.current + 8);
  return (
    <View
      key={instance.key}
      collapsable={false}
      className="absolute z-[100]"
      style={{ bottom, ...horizontalInsets }}
      pointerEvents="box-none"
      // Also fires when the slot moves, such as above the keyboard, so the clearance follows it.
      onLayout={(event) => {
        if (event.nativeEvent.layout.height === 0) pillHeight.current = null;
        reportClearance();
      }}
    >
      {notice === null ? (
        props.onOpenThread === undefined ? null : (
          <HostPressurePill
            onOpenThread={props.onOpenThread}
            onCollapsedHeightChange={(height) => {
              pillHeight.current = height;
              reportClearance();
            }}
          />
        )
      ) : (
        <Toast
          message={
            notice.action === "Settled"
              ? gt`Settled thread`
              : notice.action === "Snoozed"
                ? gt`Snoozed thread`
                : gt`Unpinned thread`
          }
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
  );
}
