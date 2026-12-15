import { useState, type ReactNode } from "react";
import { Keyboard, Platform } from "react-native";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { useGT } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  effectiveBotName,
  EnvironmentId,
  type BotIconId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";

import * as Dialog from "../../components/ui/Dialog";
import { setPreferredBotEnvironmentId } from "../../state/bot";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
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
  readonly thread?: Pick<
    EnvironmentThreadShell,
    "id" | "archivedAt" | "lineage" | "handoff" | "settledOverride" | "settledAt"
  > | null;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const navigation = useNavigation();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = useThreadTerminalMenu(props.gitControls);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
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
  const menus = [botMenu, primaryGitMenu, terminalMenu].filter(
    (menu): menu is AppBarMenu => menu !== null,
  );

  return (
    <AppBar
      title={props.title}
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
}
