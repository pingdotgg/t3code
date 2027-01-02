import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { View } from "react-native";
import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadTitleSnoozes,
  threadTitleActions,
  threadTitleDeadline,
  threadTitleRowActions,
  threadRemovalLookup,
  type ThreadTitleRowAction,
} from "@t3tools/client-runtime/state/thread-list";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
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
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { leaveRemovedThread } from "../../lib/android-workspace-navigation";
import { useNowAfter } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { useThreadListActions } from "../home/useThreadListActions";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { useThreadListNow } from "./use-thread-list-now";
import { useAtomCommand } from "../../state/use-atom-command";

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
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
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
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const thread = !denied && serverConfig ? props.thread : undefined;
  const triage = useThreadListActions();
  const navigation = useNavigation();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const sharePermitted = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(environmentId),
  );
  const [customFor, setCustomFor] = useState<string | null>(null);
  const listNow = useThreadListNow(thread ? [thread] : []);
  const gateNow = useNowAfter(threadTitleDeadline(thread ?? null));
  const now = new Date(Math.max(Date.parse(listNow), gateNow)).toISOString();
  const menu = thread && threadTitleActions(thread, now);
  const threadKey = thread ? scopedThreadKey(environmentId, thread.id) : null;
  const snoozeKey = menu?.snooze ? threadKey : null;
  if (customFor !== null && customFor !== snoozeKey) setCustomFor(null);
  const titleMenu: AppBarMenuItem[] = [];
  if (thread && menu && serverConfig) {
    const pin = menu.pin;
    if (pin)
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
        id: `snooze:${date.toDateString()}`,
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
    if (id) titleMenu.push({ id, ...action, onPress: () => void triage[id](thread) });
    if (menu.settleSnoozed) {
      titleMenu.push({
        id: "settleThread",
        ...settle,
        onPress: () => void triage.settleThread(thread),
      });
    }
    const ref = { environmentId, threadId: thread.id };

    const lookup = threadRemovalLookup(
      appAtomRegistry,
      environmentId,
      environmentThreadShells,
      environmentThreadDetails,
    );
    const leave = (action: "archive" | "delete") =>
      leaveRemovedThread(navigation, ref, action, lookup);
    const regenerating = thread.titleRegeneration != null;
    const never = thread.autoSettleDisabledAt != null;
    const rowActions = {
      rename: {
        title: gt({ context: "verb, thread action" })`Rename`,
        icon: "square.and.pencil",
        onPress: () => triage.renameThread(thread),
      },
      "mark-unread": {
        title: gt`Mark unread`,
        icon: "envelope.badge",
        onPress: () => void triage.markThreadUnread(thread),
      },
      "regenerate-title": {
        title: regenerating ? gt`Regenerating…` : gt`Regenerate title`,
        icon: "arrow.clockwise",
        disabled: regenerating,
        onPress: () => void triage.regenerateThreadTitle(thread),
      },
      "copy-thread": {
        title: gt`Copy thread`,
        icon: "text.bubble",
        onPress: async () => {
          const target = threadChipCopyTarget(ref, thread.title, undefined, m);
          if (await copyThreadReference(target)) return;
          Dialog.alert(target.failureTitle, gt`Try copying this thread again.`);
        },
      },
      "copy-thread-id": {
        title: gt`Copy thread ID`,
        icon: "doc.on.doc",
        onPress: () => copyTextWithHaptic(thread.id, { target: "thread-id" }),
      },
      "auto-settle": {
        title: gt`Auto-settle behavior`,
        icon: "timer",
        items: [
          {
            id: "enabled",
            title: gt`Follow settings`,
            selected: !never,
            onPress: () => void triage.setThreadAutoSettle(thread, true),
          },
          {
            id: "disabled",
            title: gt({ context: "never auto-settle this thread" })`Never`,
            selected: never,
            onPress: () => void triage.setThreadAutoSettle(thread, false),
          },
        ],
      },
      "share-guest": {
        title: gt`Share with guest`,
        icon: "person.badge.plus",
        onPress: () => navigation.navigate("ThreadGuestShare", ref),
      },
      archive: {
        title: gt({ context: "verb, thread action" })`Archive`,
        icon: "archivebox",
        onPress: () => void triage.archiveThread(thread, () => leave("archive")),
      },
      delete: {
        title: gt({ context: "verb, thread action" })`Delete`,
        icon: "trash",
        destructive: true,
        onPress: () => triage.confirmDeleteThread(thread, () => leave("delete")),
      },
    } satisfies Record<ThreadTitleRowAction, object>;
    const permitted = {
      operate: canOperate,
      share: canShareWithGuest(sharePermitted, serverConfig),
    };
    for (const id of threadTitleRowActions(
      thread,
      serverConfig.environment.capabilities,
      permitted,
    )) {
      titleMenu.push({ id, ...rowActions[id] });
    }
  }
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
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
      titleMenu={{
        // A menu still open from another thread must not act on this one.
        items: titleMenu.map((item) => ({
          ...item,
          id: `${threadKey}:${item.id}`,
        })),
        paneWidth: panes.contentPaneWidth,
      }}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      onBackToList={goBack}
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
