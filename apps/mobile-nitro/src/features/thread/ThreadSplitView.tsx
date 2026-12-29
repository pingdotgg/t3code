import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  addSplit,
  preferStackedAtom,
  removeSplit,
  splitCapacity,
  splitLayout,
  splitThreadsAtom,
} from "@t3tools/client-runtime/state/thread-split";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsSplitExpanded } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { openCommandPalette } from "../keyboard/CommandPalette.tsx";
import { ThreadPaneWidthContext, useThreadScreenBounds } from "./embedWidth.ts";
import { ThreadScreen } from "./ThreadScreen.tsx";

const DIVIDER_WIDTH = 1;

export function ThreadSplitView() {
  const m = useMessages();
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["Thread"];
  const main = scopeThreadRef(params.environmentId, params.threadId);
  const [threads, setThreads] = useAtom(splitThreadsAtom);
  const [preferStacked, setPreferStacked] = useAtom(preferStackedAtom);
  const { width, height, safeLeft, safeRight } = useThreadScreenBounds();
  const available = width - safeLeft - safeRight;
  const expanded = useIsSplitExpanded();
  const capacity = splitCapacity(available, height);
  const split = { capacity, threads, preferStacked };
  const group = expanded ? splitLayout(split, main) : null;
  const visible = group?.visible ?? [];
  const stacked = group?.stacked ?? false;
  const items: MenuItem[] = [];
  const title = m(msg("Open in split view"));
  const pick = () =>
    openCommandPalette({
      placeholder: title,
      excluded: [main, ...(group?.peers ?? [])],
      onSelect: (ref) =>
        setThreads((current) => addSplit({ ...split, threads: current }, main, ref)),
    });
  if (group?.canAdd) {
    items.push({ id: "split-add", title, icon: "square.split.2x1", onPress: pick });
  }
  if (group?.canSwitch) {
    items.push({
      id: "switch-layout",
      title: stacked ? m(msg("Side by side")) : m(msg("Stack vertically")),
      icon: stacked ? "square.split.2x1" : "arrow.down",
      onPress: () => {
        setPreferStacked(!stacked);
        if (!group.peers.length) pick();
      },
    });
  }
  if (group?.peers.length) {
    items.push({
      id: "split-exit",
      title: m(msg("Exit split view")),
      icon: "xmark",
      onPress: () => setThreads([]),
    });
  }
  const paneWidth =
    visible.length && !stacked
      ? (available - visible.length * DIVIDER_WIDTH) / (1 + visible.length)
      : null;
  return (
    <ThreadPaneWidthContext.Provider value={paneWidth}>
      <View
        layout={{
          flex: 1,
          flexDirection: stacked ? "column" : "row",
          gap: DIVIDER_WIDTH,
          marginLeft: paneWidth === null ? 0 : safeLeft,
          marginRight: paneWidth === null ? 0 : safeRight,
        }}
        style={{ background: theme.border }}
      >
        <ThreadScreen
          key={scopedThreadKey(main)}
          splitMenu={
            items.length
              ? { id: "split", title: m(msg("Split view")), icon: "square.split.2x1", items }
              : undefined
          }
          headerWidth={paneWidth === null ? undefined : available}
        />
        {visible.map((ref) => (
          <View
            key={scopedThreadKey(ref)}
            layout={{ flex: 1, overflow: "hidden" }}
            style={{ background: theme.screen }}
          >
            <SplitThreadPane threadRef={ref} stacked={stacked} />
          </View>
        ))}
      </View>
    </ThreadPaneWidthContext.Provider>
  );
}

function SplitThreadPane({
  threadRef,
  stacked,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly stacked: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const setThreads = useAtomSet(splitThreadsAtom);
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(threadRef.environmentId)) ===
    "connected";
  const unavailable =
    !connected || shell === null || shell.archivedAt !== null || shell.deletedAt !== null;
  const title = unavailable
    ? m(msg("Thread unavailable"))
    : shell.title || m(msg("Untitled thread"));
  const params = { ...threadRef, title, subtitle: "" };
  return (
    <>
      <SplitThreadHeader
        stacked={stacked}
        title={title}
        onOpen={unavailable ? undefined : () => navigation.replace("Thread", params)}
        onClose={() => setThreads((current) => removeSplit(current, threadRef))}
      />
      {unavailable ? null : <ThreadScreen splitPeer={params} />}
    </>
  );
}

function SplitThreadHeader(props: {
  readonly stacked: boolean;
  readonly title: string;
  readonly onOpen?: () => void;
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { top } = useSafeArea("top");
  const button = { width: 44, height: 44, alignItems: "center", justifyContent: "center" } as const;
  return (
    <View
      layout={{
        paddingTop: props.stacked ? 0 : top,
        paddingLeft: 16,
        flexDirection: "row",
        alignItems: "center",
      }}
    >
      <Text
        fontSize={15}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flex: 1 }}
      >
        {props.title}
      </Text>
      {props.onOpen ? (
        <Pressable
          layout={button}
          accessibilityTitle={m(msg("Open in main view"))}
          onPress={props.onOpen}
        >
          <Icon name="arrow.up.left.and.arrow.down.right" color={theme.icon} size={17} />
        </Pressable>
      ) : null}
      <Pressable layout={button} accessibilityTitle={m(msg("Close pane"))} onPress={props.onClose}>
        <Icon name="xmark" color={theme.icon} size={17} />
      </Pressable>
    </View>
  );
}
