import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { confirmedSnapshotAtom, threadEnvironment } from "../../state/threads.ts";
import type { TreeRowStop } from "../../ui/TreeRow.tsx";
import { confirmAction, showAlert } from "../../ui/uikit.ts";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation.ts";

// A row can be a list cell that unmounts as it scrolls away, so a Stop that has not settled is
// kept here, by what it stops, and still disables the row when it comes back.
const pendingStopsAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(Atom.keepAlive);

function setStopPending(key: string, pending: boolean) {
  const { [key]: _, ...rest } = appAtomRegistry.get(pendingStopsAtom);
  appAtomRegistry.set(pendingStopsAtom, pending ? { ...rest, [key]: true } : rest);
}

/** apps/mobile's useSubagentStop: Stop for a row, or null when nothing can be stopped by this viewer. */
export function useSubagentStop(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent | null;
  readonly childThreadId?: ThreadId | null;
  readonly childShell?: OrchestrationV2ThreadShell | null;
  readonly active?: boolean;
  readonly stopTarget?: OverviewSubagentStopTarget | null;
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
  const canStopWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const canInterrupt = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const stopKey =
    target === null
      ? null
      : `${props.environmentId}:${"subagentId" in target.input ? target.input.subagentId : target.input.threadId}`;
  const busy = useAtomValue(
    pendingStopsAtom,
    (pending) => stopKey !== null && pending[stopKey] === true,
  );
  const workflow = target?.kind === "workflow";
  if (target === null || stopKey === null || !(workflow ? canStopWorkflow : canInterrupt)) {
    return null;
  }

  const label =
    props.subagent?.workflow?.name ??
    (props.subagent !== null
      ? resolveSubagentRowPresentation(props.subagent, false, m).title
      : props.childShell?.title?.trim() || m(msg("Subagent")));
  const stop = async () => {
    setStopPending(stopKey, true);
    try {
      const confirmed = await confirmAction({
        title: workflow ? m(msg("Stop workflow?")) : m(msg("Stop agent?")),
        message: workflow
          ? m(msg`Every running agent in ${{ label }} stops.`)
          : m(msg`Stop ${{ label }}?`),
        actionTitle: m(msg({ context: "verb, confirm button" })`Stop`),
        destructive: true,
      });
      if (!confirmed) return;
      if (props.childThreadId && props.subagent?.origin !== "provider_native") {
        const snapshot = appAtomRegistry.get(confirmedSnapshotAtom(props.environmentId));
        const child = snapshot?.threads.find((row) => row.id === props.childThreadId);
        const expected = props.childShell;
        if (
          !snapshot ||
          child?.activeRunId !== expected?.activeRunId ||
          child?.latestRunId !== expected?.latestRunId
        ) {
          return;
        }
      }
      const childRunId =
        props.subagent?.origin === "provider_native" ? null : props.childShell?.activeRunId;
      const input = !childRunId
        ? target.input
        : target.kind === "thread"
          ? { ...target.input, runId: childRunId }
          : { ...target.input, childRunId };
      const result =
        target.kind === "workflow"
          ? await runAtomCommand(appAtomRegistry, orchestrationEnvironment.stopWorkflow, {
              environmentId: props.environmentId,
              input: target.input,
            })
          : await runAtomCommand(appAtomRegistry, threadEnvironment.interruptTurn, {
              environmentId: props.environmentId,
              input,
            });
      if (result._tag === "Failure") {
        void showAlert(
          workflow ? mNow(msg("Could not stop workflow")) : mNow(msg("Could not stop agent")),
          "",
        );
      }
    } finally {
      setStopPending(stopKey, false);
    }
  };

  return {
    accessibilityTitle: workflow
      ? m(msg`Stop workflow ${{ label }}`)
      : m(msg`Stop agent ${{ label }}`),
    disabled: busy,
    onPress: () => {
      if (!busy) void stop();
    },
  };
}
