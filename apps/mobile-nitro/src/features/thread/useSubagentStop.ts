import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { threadEnvironment } from "../../state/threads.ts";
import type { TreeRowStop } from "../../ui/TreeRow.tsx";
import { confirmAction, showAlert } from "../../ui/uikit.ts";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation.ts";

const CONSTANT_FALSE_ATOM = Atom.make(false);

/** apps/mobile's useSubagentStop: Stop for a row, or null when nothing can be stopped by this viewer. */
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
  const m = useMessages();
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
  const [busy, setBusy] = useState(false);
  const workflow = target?.kind === "workflow";
  if (target === null || !(workflow ? canStopWorkflow : canInterrupt)) return null;

  const stop = async () => {
    setBusy(true);
    try {
      const label =
        props.subagent?.workflow?.name ??
        (props.subagent !== null
          ? resolveSubagentRowPresentation(props.subagent, false, m).title
          : props.childShell?.title?.trim() || m(msg("Subagent")));
      const confirmed = await confirmAction({
        title: workflow ? m(msg("Stop workflow?")) : m(msg("Stop agent?")),
        message: workflow
          ? m(msg`Every running agent in ${{ label }} stops.`)
          : m(msg`Stop ${{ label }}?`),
        actionTitle: m(msg({ context: "verb, confirm button" })`Stop`),
        destructive: true,
      });
      if (!confirmed) return;
      const result =
        target.kind === "workflow"
          ? await runAtomCommand(appAtomRegistry, orchestrationEnvironment.stopWorkflow, {
              environmentId: props.environmentId,
              input: target.input,
            })
          : await runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
              environmentId: props.environmentId,
              input: target.input,
            });
      if (result._tag === "Failure") {
        void showAlert(
          workflow ? mNow(msg("Could not stop workflow")) : mNow(msg("Could not stop agent")),
          "",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  return {
    disabled: busy,
    onPress: () => {
      if (!busy) void stop();
    },
  };
}
