import {
  referenceFromUrl,
  referenceTitle,
  threadReferenceChoices,
} from "@t3tools/client-runtime/composer-reference";
import { insertMessageReference } from "../../state/use-thread-composer-state";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { useGT, useMessages } from "gt-react-native";
import { useNavigation, useNavigationState, useRoute } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  threadAgentLabel,
  threadAgentStatus,
  type ThreadAgentCounts,
} from "@t3tools/client-runtime/thread-subagents-summary";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
} from "@t3tools/client-runtime/state/thread-list";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/session";
import { useNowAfter } from "../../lib/clock";
import { useThreadListActions } from "../home/useThreadListActions";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { useThreadListNow } from "./use-thread-list-now";
import { useAtomCommand } from "../../state/use-atom-command";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";
import { useThreadServersMenu } from "./useThreadServersMenu";

export function ThreadHeader(props: {
  readonly thread?: EnvironmentThreadShell;
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly activityMenu?: AppBarMenu | null;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenAgents?: () => void;
  readonly agentCounts?: ThreadAgentCounts | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const goBack = useWorkspaceBackNavigation();
  const route = useRoute();
  const fromAgents = useNavigationState((state) => {
    const index = state.routes.findIndex((candidate) => candidate.key === route.key);
    return state.routes[index - 1]?.name === "ThreadAgents";
  });
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serversMenu = useThreadServersMenu(
    {
      environmentId,
      threadId: ThreadId.make(props.gitControls.threadId),
    },
    terminalMenu !== null,
  );
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const summaries = useAtomValue(mobilePreferencesAtom, (prefs) =>
    AsyncResult.isSuccess(prefs) ? prefs.value.summarizeRunningCommands !== false : null,
  );
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const thread = !denied && serverConfig ? props.thread : undefined;
  const triage = useThreadListActions();
  const [customFor, setCustomFor] = useState<string | null>(null);
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread ?? null));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const menu = thread && threadTitleActions(thread, now);
  const snoozeKey = thread && menu?.snooze ? `${environmentId}:${thread.id}` : null;
  if (customFor !== null && customFor !== snoozeKey) setCustomFor(null);
  const titleMenu: AppBarMenuItem[] = [];
  const details = props.thread;
  if (details && !props.draft) {
    titleMenu.push({
      id: "details",
      title: gt`Thread details`,
      icon: "info.circle",
      onPress: () => navigation.navigate("ThreadDetails", { environmentId, threadId: details.id }),
    });
    titleMenu.push({
      id: "summarize-running-commands",
      title: gt`Summarize running commands`,
      subtitle: gt`This device`,
      selected: summaries === true,
      disabled: summaries === null,
      onPress: () => void savePreferences({ summarizeRunningCommands: !summaries }),
    });
    titleMenu.push({
      id: "ports",
      title: gt`Servers and ports`,
      icon: "globe",
      onPress: () =>
        navigation.navigate("SettingsSystem", { environmentId, threadId: details.id, ports: true }),
    });
  }
  if (thread && menu && serverConfig) {
    titleMenu.push({
      id: "reference",
      title: gt`Reference in message`,
      icon: "at",
      onPress: () => {
        const ref = { environmentId, threadId: thread.id };
        const references = threadReferenceChoices({
          thread,
          sideChats: appAtomRegistry.get(environmentThreadShells.sideChatsAtom(ref)),
          descendants: appAtomRegistry.get(environmentThreadShells.descendantSubagentsAtom(ref)),
          subagents:
            appAtomRegistry.get(environmentThreadDetails.subagentsSourceAtom(ref))?.subagents ?? [],
          threads: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
        });
        void Dialog.choose(gt`Reference in message`, [
          {
            text: gt`Add link…`,
            onPress: () =>
              void Dialog.prompt({
                title: gt`Add link`,
                initialValue: "",
                placeholder: gt`Paste a URL`,
                confirmText: gt`Add`,
                onConfirm: (value) => {
                  const link = referenceFromUrl(value.trim(), "");
                  if (link) insertMessageReference(ref, link, m);
                  else Dialog.alert(gt`Enter a valid web address.`);
                },
              }),
          },
          ...references.map((reference) => ({
            text: referenceTitle(reference),
            onPress: () => insertMessageReference(ref, reference, m),
          })),
        ]);
      },
    });
    const pin = menu.pin;
    titleMenu.push({
      id: pin,
      ...(pin === "pinThread"
        ? { title: gt({ context: "verb, thread action" })`Pin`, icon: "pin" }
        : { title: gt({ context: "verb, thread action" })`Unpin`, icon: "pin.slash" }),
      onPress: () => void triage[pin](thread),
    });
    if (snoozeKey) {
      const date = new Date(now);
      const choices = threadTitleSnoozes(date, serverConfig.settings.snoozePresets, m);
      titleMenu.push({
        id: `${snoozeKey}:${date.toDateString()}`,
        title: gt`Snooze until`,
        icon: "clock",
        items: [
          ...choices.map(({ pick, ...item }) => ({
            ...item,
            onPress: () => {
              const until = pick();
              if (until) void triage.snoozeThread(thread, until);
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
    const settle = { title: gt({ context: "verb, thread action" })`Settle`, icon: "checkmark" };
    const action =
      id === "unsnoozeThread"
        ? { title: gt`Wake thread`, icon: "clock" }
        : id === "unsettleThread"
          ? {
              title: gt({ context: "verb, thread action" })`Un-settle`,
              icon: "arrow.uturn.backward",
            }
          : settle;
    titleMenu.push({ id, ...action, onPress: () => void triage[id](thread) });
    if (menu.settleSnoozed) {
      titleMenu.push({
        id: "settleThread",
        ...settle,
        onPress: () => void triage.settleThread(thread),
      });
    }
  }
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const actions: AppBarAction[] = [];
  const agentsVisible = props.inspectorMode === "agents" && panes.auxiliaryPaneVisible;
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
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, atomCommandFailureMessage(result, m));
        }
      },
    });
  }
  const threadMenu =
    gitMenu && props.activityMenu
      ? { ...gitMenu, items: [...props.activityMenu.items, ...gitMenu.items] }
      : (gitMenu ?? props.activityMenu);
  const menus = [
    threadMenu,
    terminalMenu && serversMenu
      ? { ...terminalMenu, items: [...terminalMenu.items, serversMenu] }
      : terminalMenu,
  ].filter((menu): menu is AppBarMenu => menu != null);

  const bar = (
    <AppBar
      title={props.title}
      titleMenu={{ items: titleMenu, paneWidth: panes.contentPaneWidth }}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      {...(fromAgents ? { onBack: goBack } : { onBackToList: goBack })}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      pinnedAction={
        props.agentCounts && props.onOpenAgents ? (
          <ThreadAgentsButton
            counts={props.agentCounts}
            selected={agentsVisible}
            onPress={agentsVisible ? toggleAuxiliaryPane : props.onOpenAgents}
          />
        ) : null
      }
      menus={menus}
      hideBottomBorder
    />
  );
  if (!thread || !customFor || customFor !== snoozeKey) return bar;
  return (
    <>
      {bar}
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}>
        <CustomSnoozeSheet
          onClose={() => setCustomFor(null)}
          onSnooze={(until) => void triage.snoozeThread(thread, until)}
        />
      </View>
    </>
  );
}

export function ThreadAgentsButton({
  counts,
  selected = false,
  onPress,
}: {
  readonly counts: ThreadAgentCounts;
  readonly selected?: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={threadAgentLabel(counts, m)}
      accessibilityHint={threadAgentStatus(counts, m)}
      accessibilityState={{ selected }}
      onPress={onPress}
      className="h-11 min-w-11 flex-row items-center justify-center gap-1 px-1"
    >
      <SymbolView
        name="person.2"
        size={18}
        tintColorClassName={selected ? "accent-primary" : "accent-header-foreground"}
      />
      <AppText
        maxFontSizeMultiplier={1.2}
        className="font-t3-medium text-xs tabular-nums text-header-foreground"
      >
        {counts.totalCount}
      </AppText>
      <View
        className={
          counts.waitingCount
            ? "size-1.5 rounded-full bg-adaptive-amber-700-300"
            : counts.runningCount
              ? "size-1.5 rounded-full bg-adaptive-sky-600-400"
              : "size-1.5 rounded-full bg-foreground-muted"
        }
      />
    </Pressable>
  );
}
