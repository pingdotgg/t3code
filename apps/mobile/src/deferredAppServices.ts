import { installPermissionUpdateNotice } from "./features/connection/permissionUpdateNotice";
import { installAppUpdateChecks } from "./features/updates/app-updates";
import { installUiRuntimeMemoryWarningGc } from "./lib/useUiRuntimeMemoryWarningGc";
import { appAtomRegistry } from "./state/atom-registry";
import { installComposerAttachmentUploads } from "./state/composer-attachment-uploads";
import { environmentShell } from "./state/shell";
import { environmentThreadShells, threadEnvironment } from "./state/threads";
import { subscribeComposerDraftModelReconciliation } from "./state/use-composer-drafts";
import { installSubscriptionUsageRefresh } from "./widgets/useSubscriptionUsage";

/** App loads this module once the splash screen hides; returns the services' disposers. */
export function installDeferredAppServices(): Array<() => void> {
  return [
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
    installAppUpdateChecks(),
  ];
}
