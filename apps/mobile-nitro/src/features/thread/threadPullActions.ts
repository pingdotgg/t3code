import {
  buildBoringProjectFolderScopes,
  buildHomeProjectScopes,
  resolveHomeProjectFilterScope,
  toProjectFolderGroups,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { resolveV2ItemSupport } from "@t3tools/client-runtime/state/item-support";
import {
  threadRuntimeCanArchive,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import { deriveThreadRuntime } from "@t3tools/client-runtime/state/thread-execution";
import {
  selectNextAttentionThread,
  threadListInboxReturns,
} from "@t3tools/client-runtime/state/thread-list";
import {
  canSnooze,
  effectiveSnoozed,
  resolveSnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import { latestForkableAssistantTarget } from "@t3tools/client-runtime/state/thread-workflows";
import {
  threadPullSlots,
  type ThreadPullActionId,
  type ThreadPullSettings,
} from "@t3tools/client-runtime/thread-pull-settings";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { openAppLink, openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import type { DetailRoutes } from "../../routes.ts";
import { beginNewChat, selectNewChatProject } from "../../state/newChat.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentServerConfigsAtom,
  threadListEnvironmentsAtom,
  workspaceConnections,
} from "../../state/threadList.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
} from "../../state/threads.ts";
import {
  archiveThread,
  pinThread,
  settleThread,
  snoozeThread,
  unpinThread,
} from "../home/threadListActions.ts";
import { startSideChatDraft } from "./Composer.tsx";
import { canOfferSideChat } from "./composerLocalCommands.ts";
import { forkThreadFromRun, isForkingThread } from "./ForkButton.tsx";

export type ThreadPullTone = "primary" | "success" | "warning" | "neutral";

export interface ThreadPullAction {
  readonly id: ThreadPullActionId;
  readonly icon: string;
  readonly label: string | Msg;
  readonly tone: ThreadPullTone;
}

const SETTLE: ThreadPullAction = {
  id: "settle",
  icon: "checkmark",
  label: msg({ context: "verb, thread action" })`Settle`,
  tone: "success",
};
const NEW_THREAD: ThreadPullAction = {
  id: "new-thread",
  icon: "square.and.pencil",
  label: msg({ context: "short label under a button that starts a new thread" })`New`,
  tone: "primary",
};
const SNOOZE: ThreadPullAction = {
  id: "snooze",
  icon: "clock",
  label: msg({ context: "verb, thread action" })`Snooze`,
  tone: "warning",
};
const ARCHIVE: ThreadPullAction = {
  id: "archive",
  icon: "archivebox",
  label: msg({ context: "verb, thread action" })`Archive`,
  tone: "primary",
};
const PIN: ThreadPullAction = {
  id: "pin",
  icon: "pin",
  label: msg({ context: "verb, thread action" })`Pin`,
  tone: "neutral",
};
const UNPIN: ThreadPullAction = {
  id: "pin",
  icon: "pin.slash",
  label: msg({ context: "verb, thread action" })`Unpin`,
  tone: "neutral",
};
const SIDE_CHAT: ThreadPullAction = {
  id: "side-chat",
  icon: "bubble.left.and.bubble.right",
  label: msg({ context: "short label under a button that starts a side chat" })`Side chat`,
  tone: "neutral",
};
const FORK: ThreadPullAction = {
  id: "fork",
  icon: "arrow.triangle.branch",
  label: msg({ context: "verb, thread action" })`Fork`,
  tone: "neutral",
};
const NEXT_THREAD: ThreadPullAction = {
  id: "next-thread",
  icon: "arrow.forward.circle",
  label: msg({ context: "short label under a button that opens the next thread" })`Next`,
  tone: "primary",
};

function threadPullAction(id: ThreadPullActionId, pinned: boolean): ThreadPullAction {
  switch (id) {
    case "settle":
      return SETTLE;
    case "new-thread":
      return NEW_THREAD;
    case "snooze":
      return SNOOZE;
    case "archive":
      return ARCHIVE;
    case "pin":
      return pinned ? UNPIN : PIN;
    case "side-chat":
      return SIDE_CHAT;
    case "fork":
      return FORK;
    case "next-thread":
      return NEXT_THREAD;
  }
}

export function threadPullBarActions(
  settings: ThreadPullSettings,
  pinned: boolean,
): ReadonlyArray<ThreadPullAction> {
  return threadPullSlots(settings).map((slot) => threadPullAction(slot, pinned));
}

function liveThread(threadRef: ScopedThreadRef) {
  return appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
}

function nextAttentionThread(threadRef: ScopedThreadRef, now: string) {
  const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const preferences = readPreferences();
  const listEnvironments = appAtomRegistry.get(threadListEnvironmentsAtom);
  const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
  const savedFilters = preferences.threadListFilters;
  const environmentId =
    savedFilters.environmentId !== null &&
    environments.some(
      (environment) =>
        environment.isEnabled && environment.environmentId === savedFilters.environmentId,
    )
      ? savedFilters.environmentId
      : null;
  const projectGroupingMode = preferences.projectGroupingMode;
  const projectScopes = buildHomeProjectScopes({
    projects,
    environmentId,
    projectGroupingMode,
  });
  const filterScope = resolveHomeProjectFilterScope(projectScopes, projects, {
    selectedProjectKey: savedFilters.projectKey,
    projectGroupingMode,
  });
  const scopedProjectKeys = filterScope
    ? new Set(filterScope.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const projectFolderGroups = preferences.boringSidebarEnabled
    ? toProjectFolderGroups(
        buildBoringProjectFolderScopes({ projectScopes, threads, filterScope }),
        filterScope !== null,
      )
    : null;
  return selectNextAttentionThread({
    current: threadRef,
    threads,
    now,
    environmentId,
    scopedProjectKeys,
    settlementEnvironmentIds: listEnvironments.settlementEnvironmentIds,
    snoozeEnvironmentIds: listEnvironments.snoozeEnvironmentIds,
    workingShelfEnabled: preferences.workingShelfEnabled,
    isWorking: threadListInboxReturns.isWorking,
    inboxReturnAt: threadListInboxReturns.returnedAt,
    projectFolderGroups,
  });
}

function latestForkTarget(threadRef: ScopedThreadRef) {
  const detail = appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef));
  if (detail === null) return null;
  if (threadRuntimeIsActive(deriveThreadRuntime(detail.projection))) return null;
  const shell = liveThread(threadRef);
  if (shell !== null && threadRuntimeIsActive(shell.runtime)) return null;
  return latestForkableAssistantTarget(detail.projection.visibleTurnItems, (projectedItem) => {
    const source =
      projectedItem.sourceThreadId === threadRef.threadId
        ? detail
        : appAtomRegistry.get(
            environmentThreadDetails.threadAtom({
              environmentId: threadRef.environmentId,
              threadId: projectedItem.sourceThreadId,
            }),
          );
    return source === null
      ? undefined
      : resolveV2ItemSupport(source.projection, projectedItem.sourceItemId).providerSession
          ?.capabilities;
  });
}

export function threadPullEnabledMask(
  actions: ReadonlyArray<ThreadPullAction>,
  threadRef: ScopedThreadRef,
  snooze: SnoozePresetSetting,
): number {
  const thread = liveThread(threadRef);
  const now = new Date();
  const configLoaded =
    thread !== null && appAtomRegistry.get(environmentServerConfigsAtom).has(thread.environmentId);
  const nowIso = now.toISOString();
  const enabled: Record<ThreadPullActionId, boolean> = {
    settle: configLoaded && thread.settledOverride !== "settled",
    "new-thread": true,
    snooze:
      configLoaded &&
      !effectiveSnoozed(thread, { now: nowIso }) &&
      canSnooze(thread, { now: nowIso }) &&
      resolveSnoozePreset(snooze, now) !== null,
    archive:
      thread !== null && thread.archivedAt === null && threadRuntimeCanArchive(thread.runtime),
    pin: configLoaded && thread.archivedAt === null,
    "side-chat": canOfferSideChat(threadRef),
    fork: !isForkingThread(threadRef) && latestForkTarget(threadRef) !== null,
    "next-thread":
      actions.some((action) => action.id === "next-thread") &&
      nextAttentionThread(threadRef, nowIso) !== null,
  };
  return actions.reduce(
    (mask, action, index) => (enabled[action.id] ? mask | (1 << index) : mask),
    0,
  );
}

export function runThreadPullAction(
  id: ThreadPullActionId,
  threadRef: ScopedThreadRef,
  snooze: SnoozePresetSetting,
  onReturnToList: (() => void) | undefined,
  navigation: Pick<StackNavigationProp<DetailRoutes>, "isFocused" | "push">,
): void {
  const thread = liveThread(threadRef);
  if (thread === null) return;
  switch (id) {
    case "settle":
      void settleThread(thread, onReturnToList);
      return;
    case "snooze": {
      const preset = resolveSnoozePreset(snooze, new Date());
      if (preset !== null) void snoozeThread(thread, preset.snoozedUntil, onReturnToList);
      return;
    }
    case "archive":
      void archiveThread(thread, onReturnToList);
      return;
    case "pin":
      void (thread.pinnedAt == null ? pinThread(thread) : unpinThread(thread));
      return;
    case "new-thread": {
      const project = appAtomRegistry.get(
        environmentProjects.projectAtom({
          environmentId: thread.environmentId,
          projectId: thread.projectId,
        }),
      );
      beginNewChat();
      if (project !== null && project.archivedAt == null) {
        selectNewChatProject(thread.environmentId, thread.projectId);
      }
      openNewChatWithDraft();
      return;
    }
    case "side-chat":
      if (canOfferSideChat(threadRef)) startSideChatDraft(threadRef);
      return;
    case "fork": {
      const target = latestForkTarget(threadRef);
      if (target !== null) {
        void forkThreadFromRun({
          threadRef,
          sourceThreadId: target.sourceThreadId,
          runId: target.runId,
          navigation,
        });
      }
      return;
    }
    case "next-thread": {
      const next = nextAttentionThread(threadRef, new Date().toISOString());
      if (next !== null) {
        openAppLink({ kind: "thread", environmentId: next.environmentId, threadId: next.id });
      }
      return;
    }
  }
}
