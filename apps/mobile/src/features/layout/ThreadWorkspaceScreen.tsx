import { useAtom, useAtomSet } from "@effect/atom-react";
import { HeaderHeightContext } from "@react-navigation/elements";
import { useNavigation, useNavigationState, useRoute } from "@react-navigation/native";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  addSplit,
  preferStackedAtom,
  removeSplit,
  splitCapacity,
  splitLayout,
  splitThreadsAtom,
} from "@t3tools/client-runtime/state/thread-split";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { use, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { CommandPalette } from "../keyboard/CommandPalette";
import { ThreadRouteScreen, type ThreadRouteScreenRouteProps } from "../threads/ThreadRouteScreen";
import { ThreadInspectorNavigationContext } from "../threads/thread-inspector-navigation";
import { ThreadPreviewRoute } from "../threads/thread-preview-route";
import { useAdaptiveWorkspaceLayout } from "./adaptive-workspace-context";
import {
  useWorkspaceContentWidth,
  useWorkspaceSettledContentWidth,
  WorkspaceContentWidthContext,
  WorkspaceSettledContentWidthContext,
} from "./workspace-content-width";
import { workspaceRoutesOf } from "./workspace-overlay-routes";
import { useSelectWorkspaceDetail } from "./workspace/useSelectWorkspaceDetail";

export function ThreadWorkspaceScreen({ route }: ThreadRouteScreenRouteProps) {
  const gt = useGT();
  const { layout } = useAdaptiveWorkspaceLayout();
  const width = useWorkspaceContentWidth();
  const settledWidth = useWorkspaceSettledContentWidth();
  const [capacity, setCapacity] = useState(() => splitCapacity(0, 0));
  const [picking, setPicking] = useState(false);
  const [threads, setThreads] = useAtom(splitThreadsAtom);
  const [preferStacked, setPreferStacked] = useAtom(preferStackedAtom);
  const { environmentId, threadId, draft } = route.params ?? {};
  const main =
    environmentId && threadId && !draft && layout.usesSplitView
      ? scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId))
      : null;
  const split = { capacity, threads, preferStacked };
  const group = main ? splitLayout(split, main) : null;
  const visible = group?.visible ?? [];
  const stacked = group?.stacked ?? false;
  const items: AppBarMenuItem[] = [];
  if (group?.canAdd) {
    items.push({
      id: "add-pane",
      title: gt`Open in split view`,
      icon: "square.split.2x1",
      onPress: () => setPicking(true),
    });
  } else if (picking) {
    setPicking(false);
  }
  if (group?.canSwitch) {
    items.push({
      id: "switch-layout",
      title: stacked ? gt`Side by side` : gt`Stack vertically`,
      icon: stacked ? "square.split.2x1" : "arrow.down",
      onPress: () => {
        setPreferStacked(!stacked);
        if (!group.peers.length) setPicking(true);
      },
    });
  }
  if (group?.peers.length) {
    items.push({
      id: "exit-split",
      title: gt`Exit split view`,
      icon: "xmark",
      onPress: () => setThreads([]),
    });
  }

  // Keep the main editor mounted across draft submission, resizing and opening or closing panes.
  // While split, each feed and composer measures its own column instead of the whole workspace.
  return (
    <View
      className={stacked ? "flex-1 flex-col" : "flex-1 flex-row"}
      onLayout={({ nativeEvent: { layout } }) =>
        setCapacity(splitCapacity(layout.width, layout.height))
      }
    >
      <WorkspaceContentWidthContext value={visible.length && !stacked ? null : width}>
        <WorkspaceSettledContentWidthContext
          value={visible.length && !stacked ? null : settledWidth}
        >
          <View className={visible.length ? "flex-1 overflow-hidden" : "flex-1"}>
            <ThreadRouteScreen
              route={route}
              splitMenu={
                items.length
                  ? { title: gt`Split view`, icon: "square.split.2x1", items }
                  : undefined
              }
            />
          </View>
          {visible.map((ref) => (
            <SplitThreadPane key={scopedThreadKey(ref)} thread={ref} stacked={stacked} />
          ))}
        </WorkspaceSettledContentWidthContext>
      </WorkspaceContentWidthContext>
      {picking && main && group?.canAdd ? (
        <CommandPalette
          split={{
            peers: group.peers,
            main,
            onSelect: (other) =>
              setThreads((current) => addSplit({ ...split, threads: current }, main, other)),
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </View>
  );
}

function SplitThreadPane({
  thread,
  stacked,
}: {
  readonly thread: ScopedThreadRef;
  readonly stacked: boolean;
}) {
  const navigation = useNavigation();
  const routeKey = useRoute().key;
  const selectDetail = useSelectWorkspaceDetail();
  const setThreads = useAtomSet(splitThreadsAtom);
  const overlap = useBarOverlap();
  const insets = useSafeAreaInsets();
  // The preview owns an independent navigator. Keep it live under a sheet, but not behind another page.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const shown = useNavigationState(
    (state) =>
      workspaceRoutesOf(state.routes.slice(0, state.index + 1)).workspace.at(-1)?.key === routeKey,
  );
  return (
    <View
      className={`flex-1 overflow-hidden border-border bg-screen android:bg-header ${stacked ? "border-t" : "border-l"}`}
      style={{ paddingTop: stacked ? 0 : Math.max(overlap, insets.top) }}
    >
      <HeaderHeightContext value={0}>
        <ThreadInspectorNavigationContext
          value={(inspector) => navigation.setParams({ inspector })}
        >
          {tabActive && shown ? (
            <ThreadPreviewRoute {...thread}>
              {(route) => (
                <ThreadRouteScreen
                  route={route}
                  inspectorPresentation={{
                    onOpenMain: () => selectDetail({ name: "Thread", params: route.params }),
                    onClose: () => setThreads((current) => removeSplit(current, thread)),
                  }}
                />
              )}
            </ThreadPreviewRoute>
          ) : null}
        </ThreadInspectorNavigationContext>
      </HeaderHeightContext>
    </View>
  );
}
