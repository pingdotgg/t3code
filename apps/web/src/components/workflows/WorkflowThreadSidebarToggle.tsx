import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  isWorkflowOriginThread,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { PanelLeftCloseIcon, PanelLeftIcon } from "lucide-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useWorkflowThreadOpen } from "./useWorkflowThreadOpen";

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
  const shell = useQuietThreadShell(threadRef);
  const serverConfigs = useServerConfigs();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const setWorkflowListed = useOrchestrationCommand(threadEnvironment.setWorkflowListed, {
    reportFailure: false,
  });

  if (
    threadOpen.open !== "direct" ||
    shell === null ||
    shell.archivedAt !== null ||
    !isWorkflowOriginThread(shell) ||
    serverConfigs.get(threadRef.environmentId)?.environment.capabilities.threadWorkflowPromotion !==
      true
  ) {
    return null;
  }

  const listed = shell.lineage.workflowStep !== true;
  const label = listed ? gt`Hide from sidebar` : gt`Show in sidebar`;

  const toggle = async () => {
    if (pending || !canOperate) return;
    setPending(true);
    const result = await setWorkflowListed({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, listed: !listed },
    });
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
