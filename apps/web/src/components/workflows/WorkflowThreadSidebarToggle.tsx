import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  applyOptimisticThreadUpdates,
  type OptimisticThreadShellUpdate,
} from "@t3tools/client-runtime/state/threads";
import { canToggleWorkflowThreadSidebar } from "@t3tools/client-runtime/workflows";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, useGT } from "gt-react";
import { PanelLeftCloseIcon, PanelLeftIcon } from "lucide-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import { useThreadActions } from "../../hooks/useThreadActions";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment, threadFamilies } from "../../state/threads";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useWorkflowThreadOpen } from "./useWorkflowThreadOpen";

const NO_FAMILY_THREAD = Atom.make<OrchestrationV2ThreadShell | null>(null);
const NO_PENDING_THREAD_UPDATES = Atom.make<ReadonlyArray<OptimisticThreadShellUpdate>>([]);

export function WorkflowThreadSidebarToggle({
  viaEnvironmentId,
  threadRef,
  variant,
}: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly variant: "label" | "icon";
}) {
  const gt = useGT();
  const [pending, setPending] = useState(false);
  const threadOpen = useWorkflowThreadOpen(viaEnvironmentId, threadRef.environmentId);
  const serverConfigs = useServerConfigs();
  const capabilities = serverConfigs.get(threadRef.environmentId)?.environment.capabilities;
  const supportsPromotion = capabilities?.threadWorkflowPromotion === true;
  const shell = useQuietThreadShell(threadRef);
  // The shell can omit older settled threads; their family read still carries the row.
  const rawFamilyThread = useAtomValue(
    threadOpen.open === "direct" && supportsPromotion && shell === null
      ? threadFamilies.familyThreadAtom(threadRef.environmentId, threadRef.threadId)
      : NO_FAMILY_THREAD,
  );
  const pendingUpdates = useAtomValue(
    rawFamilyThread !== null
      ? threadEnvironment.pendingThreadUpdatesAtom(threadRef.environmentId, threadRef.threadId)
      : NO_PENDING_THREAD_UPDATES,
  );
  const thread = shell ?? applyOptimisticThreadUpdates(rawFamilyThread, pendingUpdates);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const { setThreadWorkflowListed } = useThreadActions();

  if (threadOpen.open !== "direct" || !canToggleWorkflowThreadSidebar(thread, capabilities)) {
    return null;
  }

  const listed = thread.lineage.workflowStep !== true;
  const label = listed ? gt`Hide from sidebar` : gt`Show in sidebar`;

  const toggle = async () => {
    if (pending || !canOperate) return;
    const fromFamily = shell === null;
    setPending(true);
    const result = await setThreadWorkflowListed(threadRef, !listed);
    if (result._tag === "Success" && fromFamily) {
      threadFamilies.refresh(appAtomRegistry, threadRef.environmentId, threadRef.threadId);
    }
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to update sidebar visibility")),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };

  if (variant === "icon") {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant={listed ? "secondary" : "ghost-muted"}
            aria-label={label}
            aria-pressed={listed}
            disabled={!canOperate || pending}
            onClick={() => void toggle()}
          />
        }
        label={label}
      >
        {listed ? <PanelLeftCloseIcon /> : <PanelLeftIcon />}
      </SharedTooltipTrigger>
    );
  }

  return (
    <Button
      size="compact"
      variant={listed ? "secondary" : "ghost"}
      aria-pressed={listed}
      disabled={!canOperate || pending}
      onClick={() => void toggle()}
    >
      {listed ? <PanelLeftCloseIcon aria-hidden /> : <PanelLeftIcon aria-hidden />}
      {label}
    </Button>
  );
}
