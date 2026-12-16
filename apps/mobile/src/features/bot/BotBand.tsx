import { useAtomValue } from "@effect/atom-react";
import type { NavigationState } from "@react-navigation/native";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { BotTarget } from "@t3tools/client-runtime/state/bot";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  workingDurationShownMs,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import { isCompleteTurnItemRow } from "@t3tools/client-runtime/state/threads";
import {
  buildThreadFeed,
  createThreadFeedCache,
  workEntryRowLabel,
  type ThreadFeedEntry,
} from "@t3tools/client-runtime/work-log/thread-feed";
import type { EnvironmentId } from "@t3tools/contracts";
import { part, plural, useGT, useLocale, useMessages } from "gt-react-native";
import { useEffectEvent, useState, useSyncExternalStore, type ReactNode } from "react";
import { Platform, Pressable, Text as RNText, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { botTargetAtom } from "../../state/bot";
import { useQuietThreadShell } from "../../state/entities";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { useThreadQueuedCount } from "../threads/ThreadQueueControl";
import { threadRowStatusLabel } from "../threads/thread-list-v2-items";
import { BOT_SHADE_ROUTE, openBotShade, popRootRoutes, showsBotThread } from "./bot-navigation";

// Android presents routes inside the stack under the band, so full-window media hides it there.
const ANDROID_FULL_WINDOW_ROUTES: ReadonlySet<string> = new Set([
  "Welcome",
  "ThreadDevicePreview",
  "ThreadBrowserPreview",
  "ThreadLocalPreview",
]);

// DM Sans has no tabular figures, so a ticking timer in it reflows the band every second.
const TABULAR_DURATION_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontVariant: ["tabular-nums"],
} as const;

const PULL_TO_OPEN_DISTANCE = 24;

const subscribeNever = () => () => undefined;

type Resolve = Parameters<typeof workEntryRowLabel>[2];

/** The bot band above every screen; the screens below it no longer reach the status bar. */
export function BotBandLayout(props: {
  readonly state: NavigationState;
  readonly children: ReactNode;
}) {
  const target = useAtomValue(botTargetAtom);
  const insets = useSafeAreaInsets();
  const topRoute = props.state.routes[props.state.index]?.name;
  const shadeIndex = props.state.routes.findLastIndex((route) => route.name === BOT_SHADE_ROUTE);
  const botThreadIndex =
    target === null
      ? -1
      : props.state.routes.findLastIndex((route) => showsBotThread(route, target));
  const band =
    target !== null &&
    !(
      Platform.OS === "android" &&
      topRoute !== undefined &&
      ANDROID_FULL_WINDOW_ROUTES.has(topRoute)
    )
      ? target
      : null;
  return (
    <View className="flex-1">
      {band ? (
        <BotBand
          target={band}
          routesFromShade={shadeIndex < 0 ? null : props.state.index - shadeIndex + 1}
          routesOverBotThread={botThreadIndex < 0 ? null : props.state.index - botThreadIndex}
          topInset={insets.top}
        />
      ) : null}
      <SafeAreaInsetsContext value={band ? { ...insets, top: 0 } : insets}>
        {props.children}
      </SafeAreaInsetsContext>
    </View>
  );
}

function BotBand(props: {
  readonly target: BotTarget;
  /** The open shade and the routes opened over it, which a tap on the band closes together. */
  readonly routesFromShade: number | null;
  /** Routes over a full screen of the bot thread, which the band returns to instead of the shade. */
  readonly routesOverBotThread: number | null;
  readonly topInset: number;
}) {
  const shadeOpen = props.routesFromShade !== null;
  const gt = useGT();
  const m = useMessages();
  const shell = useQuietThreadShell(
    scopeThreadRef(props.target.environmentId, props.target.threadId),
  );
  const status = shell === null ? "ready" : resolveThreadListStatus(shell);
  const awaitingUser = status === "approval" || status === "input" || status === "request";
  const working = shell !== null && (status === "working" || status === "preparing");
  const statusLabel = threadRowStatusLabel(status, { goalActive: false, unread: false });
  const open = () => {
    if (props.routesOverBotThread === null) openBotShade(props.target);
    else if (props.routesOverBotThread > 0) popRootRoutes(props.routesOverBotThread);
  };
  const toggle = () => {
    if (props.routesFromShade === null) open();
    else popRootRoutes(props.routesFromShade);
  };
  const pullOpen = useEffectEvent(() => {
    if (props.routesFromShade === null) open();
  });
  const [pullDown] = useState(() =>
    Gesture.Pan()
      .activeOffsetY(12)
      .failOffsetX([-24, 24])
      .onEnd((event) => {
        if (event.translationY > PULL_TO_OPEN_DISTANCE) runOnJS(pullOpen)();
      }),
  );
  return (
    <GestureDetector gesture={pullDown}>
      <View
        style={{ paddingTop: props.topInset }}
        className={cn("border-b border-border-subtle", awaitingUser ? "bg-warning" : "bg-header")}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={shadeOpen ? gt`Close bot` : gt`Open bot`}
          onPress={toggle}
          className="h-9 flex-row items-center gap-2 px-4 active:opacity-70"
        >
          <SymbolView
            name="robot"
            size={15}
            tintColorClassName={
              awaitingUser ? "accent-warning-foreground" : "accent-header-foreground"
            }
          />
          <Text
            className={cn(
              "text-xs font-t3-bold",
              awaitingUser ? "text-warning-foreground" : "text-header-foreground",
            )}
          >
            {gt({ context: "name of the one ongoing assistant conversation" })`Bot`}
          </Text>
          {statusLabel ? (
            <SymbolView
              name={statusLabel.icon}
              size={12}
              tintColorClassName={statusLabel.iconTintClassName}
            />
          ) : null}
          {working ? (
            <BotBandWork shell={shell} fallback={statusLabel?.label ? m(statusLabel.label) : ""} />
          ) : (
            <Text
              numberOfLines={1}
              className={cn(
                "min-w-0 flex-1 text-xs",
                statusLabel?.className ?? "text-foreground-muted",
              )}
            >
              {statusLabel?.label ? m(statusLabel.label) : gt`Message the bot`}
            </Text>
          )}
          <SymbolView
            name={shadeOpen ? "chevron.up" : "chevron.down"}
            size={11}
            tintColorClassName="accent-icon-muted"
          />
        </Pressable>
      </View>
    </GestureDetector>
  );
}

/** The running turn's latest tool, its time, and the queue. Reads the thread detail while mounted. */
function BotBandWork(props: { readonly shell: EnvironmentThreadShell; readonly fallback: string }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const ref = scopeThreadRef(props.shell.environmentId, props.shell.id);
  const structure = useQuietThreadStructure(ref);
  const queued = useThreadQueuedCount(ref);
  const [feedCache] = useState(createThreadFeedCache);
  const activeRunId = props.shell.runtime?.activeRunId ?? null;
  const projection = structure?.projection ?? null;
  // Only the running turn's tool rows: the bot's history grows for good.
  const tool =
    projection === null || activeRunId === null
      ? null
      : latestToolLabel(
          buildThreadFeed(
            projection.visibleTurnItems
              .filter(isCompleteTurnItemRow)
              .filter((row) => row.item.runId === activeRunId),
            {
              attempts: projection.attempts,
              nodes: projection.nodes,
              cache: feedCache,
              resolve: m,
              locale,
            },
          ),
          m,
        );
  const startedAt = resolveThreadWorkingStartedAt({
    latestRun: props.shell.latestRun,
    runtime: props.shell.runtime,
  });
  return (
    <>
      <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground">
        {tool ?? props.fallback}
      </Text>
      {startedAt === null ? null : (
        <BotBandElapsed environmentId={props.shell.environmentId} startedAt={startedAt} />
      )}
      {queued > 0 ? (
        <Text className="text-2xs text-foreground-muted">
          {gt`${plural({ count: queued }, { other: part`${{ count: queued }} queued` })}`}
        </Text>
      ) : null}
    </>
  );
}

function latestToolLabel(feed: ReadonlyArray<ThreadFeedEntry>, resolve: Resolve): string | null {
  for (let index = feed.length - 1; index >= 0; index -= 1) {
    const entry = feed[index]!;
    if (entry.type === "work-toggle") return entry.summary;
    if (entry.type !== "activity-group") continue;
    const activity = entry.activities.at(-1);
    if (activity) {
      return activity.groupStandIn?.label ?? workEntryRowLabel(activity.workEntry, false, resolve);
    }
  }
  return null;
}

function BotBandElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string;
}) {
  const m = useMessages();
  const appActive = useAppActive();
  const startedAtMs = Date.parse(props.startedAt);
  const readShownMs = () =>
    workingDurationShownMs(
      toServerClock(props.environmentId, secondTick.getSnapshot()) - startedAtMs,
    );
  const shownMs = useSyncExternalStore(
    appActive ? secondTick.subscribe : subscribeNever,
    readShownMs,
    readShownMs,
  );
  return (
    <Text className="text-xs text-foreground-muted">
      <RNText style={TABULAR_DURATION_STYLE}>{formatWorkingDurationLabel(shownMs, m)}</RNText>
    </Text>
  );
}
