import { useAtomValue } from "@effect/atom-react";
import {
  resolveOverviewSubagentStopTarget,
  type OverviewSubagentStopTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import type { TreeRowStop } from "../../components/ui/TreeRow.types";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveSubagentRowTitle } from "./threadAgentsPresentation";

/** Stop for a row, or null when there is nothing to stop or the viewer may not stop it. */
export function useSubagentStop(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent | null;
  readonly childThreadId?: ThreadId | null;
  readonly childShell?: OrchestrationV2ThreadShell | null;
  readonly active?: boolean;
  readonly stopTarget?: OverviewSubagentStopTarget | null;
}): TreeRowStop | null {
  const gt = useGT();
  const messages = useMessages();
  const target =
    props.stopTarget !== undefined
      ? props.stopTarget
      : resolveOverviewSubagentStopTarget({
          subagent: props.subagent,
          childThreadId: props.childThreadId ?? props.subagent?.childThreadId ?? null,
          childShell: props.childShell ?? null,
          active: props.active ?? false,
        });
  const canStopWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const canInterrupt = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const [busyState, setBusyState] = useState<{
    readonly targetKey: string;
    readonly phase: "confirming" | "stopping";
  } | null>(null);

  const workflow = target?.kind === "workflow";
  if (target === null || !(workflow ? canStopWorkflow : canInterrupt)) return null;

  const stopTargetKey =
    target.kind === "thread"
      ? `thread:${target.input.threadId}`
      : `${target.kind}:${target.input.threadId}:${target.input.subagentId}`;
  const phase = busyState?.targetKey === stopTargetKey ? busyState.phase : "idle";
  const busy = phase !== "idle";
  const stopping = phase === "stopping";
  const clearBusy = () =>
    setBusyState((current) => (current?.targetKey === stopTargetKey ? null : current));
  const label =
    props.subagent?.workflow?.name ??
    (props.subagent !== null
      ? resolveSubagentRowTitle(props.subagent, messages)
      : props.childShell?.title?.trim() || gt`Subagent`);
  const stop = async () => {
    setBusyState({ targetKey: stopTargetKey, phase: "stopping" });
    const result = await (
      target.kind === "workflow"
        ? stopWorkflow({ environmentId: props.environmentId, input: target.input })
        : interruptTurn({ environmentId: props.environmentId, input: target.input })
    ).finally(clearBusy);
    if (result._tag === "Failure") {
      Dialog.alert(workflow ? gt`Could not stop workflow` : gt`Could not stop agent`);
    }
  };

  return {
    accessibilityLabel: workflow
      ? stopping
        ? gt`Stopping workflow ${{ label }}`
        : gt`Stop workflow ${{ label }}`
      : stopping
        ? gt`Stopping agent ${{ label }}`
        : gt`Stop agent ${{ label }}`,
    disabled: busy,
    onPress: () => {
      if (busy) return;
      setBusyState({ targetKey: stopTargetKey, phase: "confirming" });
      Dialog.confirm({
        title: workflow ? gt`Stop workflow?` : gt`Stop agent?`,
        message: workflow ? gt`Every running agent in ${{ label }} stops.` : gt`Stop ${{ label }}?`,
        confirmText: gt({ context: "verb, confirm button" })`Stop`,
        destructive: true,
        onCancel: clearBusy,
        onConfirm: () => void stop(),
      });
    },
  };
}
