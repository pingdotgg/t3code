import { isBotThread } from "@t3tools/client-runtime/bot";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { effectiveBotName, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useCallback, useMemo, useState, type ReactNode } from "react";

import { Inspector, useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import type { BotTabChromeProps } from "../threads/ThreadRouteScreen";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { BotMemorySheet } from "./BotMemorySheet";
import { BotMissionInspector, type BotMissionTab } from "./BotMissionInspector";
import { BotQueueBanner, useBotQueueSummary } from "./BotQueueBanner";

function firstParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim() === "" ? null : first;
}

/**
 * Adds the Bot Mission Panel, one-line queue banner, and Bot chrome to a Bot thread opened
 * directly through `/threads/<environment>/<thread>` instead of the Bot tab.
 */
export function BotDirectThreadFallback(props: {
  readonly routeParams: {
    readonly environmentId?: string | string[];
    readonly threadId?: string | string[];
    readonly draft?: unknown;
  };
  readonly hasBotTab: boolean;
  readonly children: (botTab: BotTabChromeProps | null) => ReactNode;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const serverConfigs = useServerConfigs();
  const rawEnvironmentId = firstParam(props.routeParams.environmentId);
  const rawThreadId = firstParam(props.routeParams.threadId);
  const environmentId = rawEnvironmentId === null ? null : EnvironmentId.make(rawEnvironmentId);
  const threadId = rawThreadId === null ? null : ThreadId.make(rawThreadId);
  const candidate = !props.hasBotTab && props.routeParams.draft === undefined;
  const shellRef =
    candidate && environmentId !== null && threadId !== null
      ? scopeThreadRef(environmentId, threadId)
      : null;
  const shell = useQuietThreadShell(shellRef);
  const isBotThreadRoute =
    candidate &&
    environmentId !== null &&
    threadId !== null &&
    isBotThread(shell ?? { environmentId, id: threadId, archivedAt: null }, serverConfigs);
  const settings = environmentId === null ? undefined : serverConfigs.get(environmentId)?.settings;
  const botName = effectiveBotName(settings?.botName);
  const queueSummary = useBotQueueSummary(environmentId, isBotThreadRoute);
  const [activeTab, setActiveTab] = useState<BotMissionTab>("queue");
  const [memoryOpen, setMemoryOpen] = useState(false);
  const openThread = useCallback(
    (targetThreadId: ThreadId) => {
      if (environmentId === null || targetThreadId === threadId) return;
      navigation.dispatch(
        StackActions.push("Thread", {
          environmentId: String(environmentId),
          threadId: String(targetThreadId),
        }),
      );
    },
    [environmentId, navigation, threadId],
  );
  const inspectorContent = useMemo(
    () =>
      environmentId === null || threadId === null
        ? null
        : {
            active: "mission",
            panes: [
              {
                key: "mission",
                render: () => (
                  <BotMissionInspector
                    environmentId={environmentId}
                    botName={botName}
                    activeTab={activeTab}
                    onTabChange={setActiveTab}
                    onOpenThread={openThread}
                    currentThreadId={threadId}
                  />
                ),
              },
            ],
          },
    [activeTab, botName, environmentId, openThread, threadId],
  );

  if (
    !isBotThreadRoute ||
    environmentId === null ||
    threadId === null ||
    inspectorContent === null
  ) {
    return <>{props.children(null)}</>;
  }
  const openSettings = () => {
    navigation.dispatch(StackActions.push("SettingsBot", { environmentId: String(environmentId) }));
  };
  const openSupervision = () => {
    navigation.dispatch(
      StackActions.push("BotSupervision", {
        environmentId: String(environmentId),
        botName,
      }),
    );
  };
  const botTab: BotTabChromeProps = {
    title: botName,
    actions: [
      {
        accessibilityLabel: gt`Mission panel`,
        icon: "sidebar.right",
        separateBackground: false,
        onPress: showInspector,
      },
    ],
    menus: [
      {
        title: gt`More`,
        icon: "ellipsis",
        items: [
          {
            id: "memory",
            title: gt`Memory & instructions`,
            icon: "doc.text",
            onPress: () => setMemoryOpen(true),
          },
          {
            id: "settings",
            title: gt`Bot settings`,
            icon: "slider.horizontal.3",
            onPress: openSettings,
          },
          {
            id: "supervision",
            title: gt`Supervision`,
            icon: "exclamationmark.shield",
            onPress: openSupervision,
          },
        ],
      },
    ],
    topBanner:
      queueSummary.count > 0 ? (
        <BotQueueBanner
          count={queueSummary.count}
          firstTitle={queueSummary.firstTitle}
          onPress={() => {
            setActiveTab("queue");
            showInspector();
          }}
        />
      ) : undefined,
  };
  return (
    <>
      <Inspector content={inspectorContent} />
      {memoryOpen ? (
        <BotMemorySheet
          environmentId={environmentId}
          botCustomInstructions={settings?.botCustomInstructions ?? ""}
          onClose={() => setMemoryOpen(false)}
        />
      ) : null}
      {props.children(botTab)}
    </>
  );
}
