import type { NavigationState } from "@react-navigation/native";

import { installPermissionUpdateNotice } from "./features/connection/permissionUpdateNotice";
import {
  presentPendingIncomingShare,
  pruneIncomingShareImports,
  startIncomingShareInbox,
} from "./features/sharing/IncomingShareProvider";
import { pruneNewTaskBranchCheckouts } from "./features/threads/NewTaskDraftRouteScreen";
import { pruneNewTaskFlowStates } from "./features/threads/new-task-flow-state";
import { installAppUpdateChecks } from "./features/updates/app-updates";
import { rootNavigationRef } from "./lib/rootNavigation";
import { installUiRuntimeMemoryWarningGc } from "./lib/useUiRuntimeMemoryWarningGc";
import { readBootSnapshotSync, updateBootSnapshot } from "./persistence/boot-snapshot";
import { appAtomRegistry } from "./state/atom-registry";
import { installComposerAttachmentUploads } from "./state/composer-attachment-uploads";
import { environmentShell } from "./state/shell";
import { threadOutboxManager } from "./state/thread-outbox";
import { installThreadOutboxDelivery } from "./state/threadOutboxDelivery";
import { environmentThreadShells, threadEnvironment } from "./state/threads";
import { subscribeComposerDraftModelReconciliation } from "./state/use-composer-drafts";
// Registers its draft pruner at module scope; deferred until after splash hides.
import "./state/use-selected-thread-requests";
import { installSubscriptionUsageRefresh } from "./widgets/useSubscriptionUsage";

export function handleDeferredNavigationStateChange(state: NavigationState | undefined): void {
  presentPendingIncomingShare();
  if (!state) return;
  pruneNewTaskFlowStates(state);
  pruneNewTaskBranchCheckouts(state);
  pruneIncomingShareImports(state);
}

/** App loads this module once the splash screen hides; returns the services' disposers. */
export function installDeferredAppServices(options: {
  readonly outboxAlreadyInstalled: boolean;
}): Array<() => void> {
  let lastHasQueuedOutbox = readBootSnapshotSync()?.hasQueuedOutbox;
  const unsubscribeOutboxFlag = appAtomRegistry.subscribe(
    threadOutboxManager.queuedMessagesByThreadKeyAtom,
    (grouped) => {
      const hasQueuedOutbox = Object.keys(grouped).length > 0;
      if (hasQueuedOutbox !== lastHasQueuedOutbox) {
        lastHasQueuedOutbox = hasQueuedOutbox;
        updateBootSnapshot({ hasQueuedOutbox });
      }
    },
    { immediate: true },
  );

  const disposers: Array<() => void> = [
    installUiRuntimeMemoryWarningGc(),
    subscribeComposerDraftModelReconciliation({
      registry: appAtomRegistry,
      threadShellAtom: environmentThreadShells.threadShellAtom,
      threadRefsAtom: environmentThreadShells.threadRefsAtom,
      shellStateAtom: environmentShell.stateAtom,
      pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
    }),
    installSubscriptionUsageRefresh(),
    installPermissionUpdateNotice(),
    installComposerAttachmentUploads(),
    startIncomingShareInbox(),
    installAppUpdateChecks(),
    unsubscribeOutboxFlag,
  ];
  if (!options.outboxAlreadyInstalled) {
    disposers.push(installThreadOutboxDelivery());
  }

  if (rootNavigationRef.isReady()) {
    handleDeferredNavigationStateChange(rootNavigationRef.getRootState());
  }

  return disposers;
}
