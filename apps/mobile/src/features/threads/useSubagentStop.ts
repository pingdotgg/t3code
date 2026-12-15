import { useAtomValue } from "@effect/atom-react";
import {
  resolveOverviewSubagentStopTarget,
  type OverviewSubagentStopTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import type { TreeRowStop } from "../../components/ui/TreeRow.types";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";

const CONSTANT_FALSE_ATOM = Atom.make(false).pipe(Atom.withLabel("mobile-subagent-stop:false"));

/** Stop for a row, or null when there is nothing to stop or the viewer may not stop it. */
export function useSubagentStop(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent | null;
  readonly childThreadId?: ThreadId | null;
  readonly childShell?: OrchestrationV2ThreadShell | null;
  readonly active?: boolean;
  readonly stopTarget?: OverviewSubagentStopTarget | null;
  readonly canStopWorkflow?: boolean;
  readonly canInterrupt?: boolean;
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
  const canStopWorkflowSubscribed = useAtomValue(
    props.canStopWorkflow === undefined && target?.kind === "workflow"
      ? orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId)
      : CONSTANT_FALSE_ATOM,
  );
  const canInterruptSubscribed = useEnvironmentScope(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const canStopWorkflow = props.canStopWorkflow ?? canStopWorkflowSubscribed;
  const canInterrupt = props.canInterrupt ?? canInterruptSubscribed;
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const [phase, setPhase] = useState<"idle" | "confirming" | "stopping">("idle");

  const workflow = target?.kind === "workflow";
  if (target === null || !(workflow ? canStopWorkflow : canInterrupt)) return null;

  const busy = phase !== "idle";
  const stopping = phase === "stopping";
  const label =
    props.subagent?.workflow?.name ??
    (props.subagent !== null
      ? resolveSubagentRowPresentation(props.subagent, false, messages).title
      : props.childShell?.title?.trim() || gt`Subagent`);
  const stop = async () => {
    setPhase("stopping");
    const result = await (
      target.kind === "workflow"
        ? stopWorkflow({ environmentId: props.environmentId, input: target.input })
        : interruptTurn({ environmentId: props.environmentId, input: target.input })
    ).finally(() => setPhase("idle"));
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
      setPhase("confirming");
      Dialog.confirm({
        title: workflow ? gt`Stop workflow?` : gt`Stop agent?`,
        message: workflow ? gt`Every running agent in ${{ label }} stops.` : gt`Stop ${{ label }}?`,
        confirmText: gt({ context: "verb, confirm button" })`Stop`,
        destructive: true,
        onCancel: () => setPhase("idle"),
        onConfirm: () => void stop(),
      });
    },
  };
}
