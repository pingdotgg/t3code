import { useState, type ReactNode } from "react";
import { Keyboard, Platform, View } from "react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { msg, useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadTitleActions,
  threadTitleDeadline,
  threadTitleSnoozes,
} from "@t3tools/client-runtime/state/thread-list";
import {
  resolveThreadAutoMergeMenuState,
  type ThreadAutoMergeTarget,
} from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  effectiveBotName,
  EnvironmentId,
  type BotIconId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";

import * as Dialog from "../../components/ui/Dialog";
import { useNowAfter } from "../../lib/clock";
import { setPreferredBotEnvironmentId } from "../../state/bot";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { threadEnvironment } from "../../state/threads";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { useThreadListActions } from "../home/useThreadListActions";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { useThreadListNow } from "./use-thread-list-now";
import { BotPetIcon } from "../bot/BotPetIcon";
import {
  botNativeIosSfSymbol,
  botSymbolName,
  isMobileBotSupervisionEligible,
  isMobileThreadSupervisedByBot,
} from "../bot/bot.logic";
import { updateMobileBotSupervision } from "../bot/botSupervisionUpdates";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  useThreadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

const BOT_MENU_ICON_RENDERERS: Readonly<
  Record<BotIconId, (props: { readonly size: number; readonly color: string }) => ReactNode>
> = {
  cat: ({ size, color }) => <BotPetIcon icon="cat" size={size} color={color} />,
  paw: ({ size, color }) => <BotPetIcon icon="paw" size={size} color={color} />,
  dog: ({ size, color }) => <BotPetIcon icon="dog" size={size} color={color} />,
  rabbit: ({ size, color }) => <BotPetIcon icon="rabbit" size={size} color={color} />,
  bird: ({ size, color }) => <BotPetIcon icon="bird" size={size} color={color} />,
  squirrel: ({ size, color }) => <BotPetIcon icon="squirrel" size={size} color={color} />,
  turtle: ({ size, color }) => <BotPetIcon icon="turtle" size={size} color={color} />,
  fish: ({ size, color }) => <BotPetIcon icon="fish" size={size} color={color} />,
  bot: ({ size, color }) => <BotPetIcon icon="bot" size={size} color={color} />,
};

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly thread?: EnvironmentThreadShell | null;
  readonly threadListed?: boolean;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly activityMenu?: AppBarMenu | null;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const navigation = useNavigation();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = useThreadTerminalMenu(props.gitControls);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const setAutoMergeSettle = useAtomCommand(threadEnvironment.setPullRequestAutoMergeSettle, {
    reportFailure: false,
  });
  const triageThread =
    !props.draft && props.threadListed !== false && !denied && serverConfig && props.thread
      ? props.thread
      : undefined;
  const triage = useThreadListActions();
  const [customFor, setCustomFor] = useState<string | null>(null);
  const listNow = useThreadListNow(triageThread ? [triageThread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(triageThread ?? null));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const menu = triageThread && threadTitleActions(triageThread, now);
  const snoozeKey = triageThread && menu?.snooze ? `${environmentId}:${triageThread.id}` : null;
  if (customFor !== null && customFor !== snoozeKey) setCustomFor(null);
  const titleMenu: AppBarMenuItem[] = [];
  if (triageThread && menu && serverConfig) {
    if (snoozeKey) {
      const date = new Date(now);
      const choices = threadTitleSnoozes(date, serverConfig.settings.snoozePresets, t);
      titleMenu.push({
        id: `${snoozeKey}:${date.toDateString()}`,
        title: gt`Snooze until`,
        icon: "clock",
        items: [
          ...choices.map(({ pick, ...item }) => ({
            ...item,
            onPress: () => {
              const until = pick();
              if (until) void triage.snoozeThread(triageThread, until);
              else
                Dialog.alert(
                  gt`Could not snooze thread`,
                  gt`That snooze time has passed. Choose another time.`,
                );
            },
          })),
          {
            id: "custom",
            title: gt({ context: "custom snooze time" })`Custom…`,
            onPress: () => setCustomFor(snoozeKey),
          },
        ],
      });
    }
    const id = menu.primary;
    const action =
      id === "unsnoozeThread"
        ? { title: gt`Wake thread`, icon: "clock" }
        : id === "unsettleThread"
          ? {
              title: gt({ context: "verb, thread action" })`Un-settle`,
              icon: "arrow.uturn.backward",
            }
          : { title: gt({ context: "verb, thread action" })`Settle`, icon: "checkmark" };
    titleMenu.push({ id, ...action, onPress: () => void triage[id](triageThread) });
    const autoMerge = resolveThreadAutoMergeMenuState({
      capabilities: serverConfig.environment.capabilities,
      thread: triageThread,
    });
    if (autoMerge !== null) {
      const runAutoMerge = async (
        enabled: boolean,
        target?: Partial<
          Pick<
            ThreadAutoMergeTarget,
            "url" | "host" | "target" | "repository" | "number" | "projectId"
          >
        >,
      ) => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        const result = await setAutoMergeSettle({
          environmentId,
          input: {
            threadId: triageThread.id,
            enabled,
            ...(target?.projectId !== undefined ? { projectId: target.projectId } : {}),
            ...(target?.url !== undefined ? { url: target.url } : {}),
            ...(target?.host !== undefined ? { host: target.host } : {}),
            ...(target?.target !== undefined ? { target: target.target } : {}),
            ...(target?.repository !== undefined ? { repository: target.repository } : {}),
            ...(target?.number !== undefined ? { number: target.number } : {}),
          },
        });
        if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            enabled ? t("Could not enable auto-merge") : t("Could not cancel auto-merge"),
            errorDisplayMessage(squashAtomCommandFailure(result), m) ??
              m(msg("An error occurred.")),
          );
        }
      };
      if (autoMerge.mode === "armed") {
        titleMenu.push({
          id: "cancel-auto-merge-settle",
          title: t("Cancel merge & settle"),
          icon: "xmark.circle",
          disabled: !canOperate,
          onPress: () => void runAutoMerge(false, autoMerge.link),
        });
      } else if (autoMerge.targets.length === 1) {
        const target = autoMerge.targets[0]!;
        titleMenu.push({
          id: "auto-merge-settle",
          title: t("Merge & settle when checks pass"),
          icon: PullRequestGlyph.merged,
          disabled: !canOperate || !canWriteSourceControl,
          onPress: () => void runAutoMerge(true, target),
        });
      } else if (autoMerge.targets.length > 1) {
        titleMenu.push({
          id: "auto-merge-settle",
          title: t("Merge & settle when checks pass"),
          icon: PullRequestGlyph.merged,
          disabled: !canOperate || !canWriteSourceControl,
          items: autoMerge.targets.map((target) => ({
            id: `auto-merge-settle:${target.url}`,
            title: target.title ? `#${target.number} ${target.title}` : `#${target.number}`,
            onPress: () => void runAutoMerge(true, target),
          })),
        });
      }
    }
  }
  const canUpdateBotSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const [isUpdatingBotSupervision, setIsUpdatingBotSupervision] = useState(false);
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const actions: AppBarAction[] = [];
  if (props.hasThreadCwd) {
    actions.push({
      accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
      icon: "folder",
      selected: filesVisible,
      disabled: !props.gitControls.canOpenFiles,
      separateBackground: false,
      onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
    });
  }
  if (props.cwd && serverConfig?.availableEditors.includes("devin")) {
    actions.push({
      accessibilityLabel: gt`Open in ${{ editor: "Devin" }}`,
      icon: "desktopcomputer",
      subtitle: serverConfig.environment.label,
      overflowOnly: true,
      disabled: !canOperate,
      onPress: async () => {
        if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
          return;
        const result = await openInEditor({
          environmentId,
          input: { cwd: props.cwd, editor: "devin" },
        });
        if (AsyncResult.isFailure(result)) {
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, String(Cause.squash(result.cause)));
        }
      },
    });
  }
  const botThread = !props.draft ? (props.thread ?? null) : null;
  const serverSettings = serverConfig?.settings ?? null;
  const openBotChat = () => {
    Keyboard.dismiss();
    // Land the Bot page on the environment this thread belongs to, not the first one.
    setPreferredBotEnvironmentId(environmentId);
    // Push Bot over the current thread so Back returns to this thread instead of the list.
    // The route parameter, unlike the tab entry, may open a temporarily offline host.
    navigation.dispatch(StackActions.push("Bot", { environmentId }));
  };
  const botSupervisionEligible =
    botThread !== null &&
    serverSettings !== null &&
    isMobileBotSupervisionEligible(botThread, serverSettings);
  let botMenu: AppBarMenu | null = null;
  if (botSupervisionEligible && botThread !== null && serverSettings !== null) {
    const isSupervised = isMobileThreadSupervisedByBot(botThread.id, serverSettings);
    const botName = effectiveBotName(serverSettings.botName);
    const botIcon = serverSettings.botIcon;
    // Android's native menu wants Tabler names; iOS wants an SF Symbol (`cpu` for the robot).
    const botMenuItemIcon =
      Platform.OS === "ios" ? botNativeIosSfSymbol(botIcon) : botSymbolName(botIcon);
    const toggleBotSupervision = async (action: "pause" | "resume") => {
      if (isUpdatingBotSupervision) return;
      setIsUpdatingBotSupervision(true);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const result = await updateMobileBotSupervision(environmentId, botThread.id, action).catch(
        () => null,
      );
      setIsUpdatingBotSupervision(false);
      if (result !== null && AsyncResult.isFailure(result)) {
        Dialog.alert(
          gt`Failed to update ${{ name: botName }} supervision`,
          String(Cause.squash(result.cause)),
        );
      }
    };
    botMenu = {
      title: botName,
      icon: botSymbolName(botIcon),
      customIcon: BOT_MENU_ICON_RENDERERS[botIcon],
      statusDot: isSupervised ? "active" : "inactive",
      status: isSupervised
        ? gt`${{ name: botName }} is supervising`
        : gt`${{ name: botName }} supervision paused`,
      onLongPress: () => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        openBotChat();
      },
      primaryInCompactAndroid: isSupervised,
      separateBackground: false,
      items: [
        isSupervised
          ? {
              id: "bot:pause",
              title: gt`Pause ${{ name: botName }} supervision`,
              icon: "eye.slash",
              disabled: !canUpdateBotSettings || isUpdatingBotSupervision,
              onPress: () => {
                void toggleBotSupervision("pause");
              },
            }
          : {
              id: "bot:resume",
              title: gt`Resume ${{ name: botName }} supervision`,
              icon: botMenuItemIcon,
              disabled: !canUpdateBotSettings || isUpdatingBotSupervision,
              onPress: () => {
                void toggleBotSupervision("resume");
              },
            },
        {
          id: "bot:open",
          title: gt`Open ${{ name: botName }}`,
          icon: botMenuItemIcon,
          onPress: openBotChat,
        },
      ],
    };
  }
  const primaryGitMenu =
    gitMenu && !props.draft ? { ...gitMenu, primaryInCompactAndroid: true } : gitMenu;
  const threadMenu =
    primaryGitMenu && props.activityMenu
      ? { ...primaryGitMenu, items: [...props.activityMenu.items, ...primaryGitMenu.items] }
      : (primaryGitMenu ?? props.activityMenu ?? null);
  const menus = [botMenu, threadMenu, terminalMenu].filter(
    (menu): menu is AppBarMenu => menu !== null,
  );

  const bar = (
    <AppBar
      title={props.title}
      titleMenu={{ items: titleMenu, paneWidth: panes.contentPaneWidth }}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      onBackToList={goBack}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: t("Return to chat"),
              icon: Platform.OS === "android" ? "arrow.left" : "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={menus}
      hideBottomBorder
    />
  );
  if (!triageThread || !customFor || customFor !== snoozeKey) return bar;
  return (
    <>
      {bar}
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}>
        <CustomSnoozeSheet
          onClose={() => setCustomFor(null)}
          onSnooze={(until) => void triage.snoozeThread(triageThread, until)}
        />
      </View>
    </>
  );
}
