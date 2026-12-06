import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { followAutoThreads } from "../../lib/autoPlacementMigration";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadEnvironment } from "../../state/threads";
import {
  canMoveThreadsAtom,
  openThreadHandoffDialog,
  threadHandoffEnvironment,
} from "../../state/threadHandoff";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

const failureMessage = (error: unknown) => (error instanceof Error ? error.message : undefined);

/**
 * The host picker for a thread that has started: picking a machine moves the thread there and
 * pins it, picking the machine it is on pins it in place, and Auto hands it back to load
 * balancing. Null when the thread cannot move.
 */
export function useStartedThreadHost(input: {
  readonly thread: EnvironmentThreadShell | null;
  readonly envLocked: boolean;
  readonly hasMultipleEnvironments: boolean;
  readonly autoAvailable: boolean;
  readonly machineLabel: string | undefined;
}) {
  const gt = useGT();
  const { thread } = input;
  const canMove = useAtomValue(canMoveThreadsAtom(thread?.environmentId ?? ("" as EnvironmentId)));
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const startMove = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  if (
    thread === null ||
    !input.envLocked ||
    !input.hasMultipleEnvironments ||
    !canMove ||
    thread.archivedAt !== null ||
    thread.lineage.relationshipToParent === "subagent" ||
    !threadCanStartHandoff(thread.handoff)
  ) {
    return null;
  }
  const autoPlaced = thread.autoPlaced === true;

  const setAutoPlaced = async (next: boolean) => {
    const result = await updateMetadata({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, autoPlaced: next },
    });
    if (result._tag === "Success") return true;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: next
          ? gt`Could not hand the thread back to Auto balance`
          : gt`Could not pin the thread to this machine`,
        description: failureMessage(squashAtomCommandFailure(result)),
      }),
    );
    return false;
  };

  const moveTo = async (target: EnvironmentId) => {
    const listed = await executeAtomQuery(
      appAtomRegistry,
      threadHandoffEnvironment.options({
        environmentId: thread.environmentId,
        input: { threadId: thread.id },
      }),
      { refresh: true, reportFailure: false },
    );
    const option =
      listed._tag === "Success"
        ? listed.value.options.find((candidate) => candidate.environmentId === target)
        : undefined;
    // The dialog asks for the project, or says why the machine cannot take the thread.
    if (option === undefined || option.reason !== null || option.projectSelectionRequired) {
      openThreadHandoffDialog(scopeThreadRef(thread.environmentId, thread.id), target);
      return;
    }
    const started = await startMove({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, environmentId: target },
    });
    if (started._tag !== "Failure" || isAtomCommandInterrupted(started)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not move the thread to ${{ machine: option.label }}`,
        description: failureMessage(squashAtomCommandFailure(started)),
      }),
    );
  };

  return {
    autoEnvironmentLabel:
      input.autoAvailable && autoPlaced
        ? input.machineLabel
          ? gt`Auto · ${{ machine: input.machineLabel }}`
          : gt`Auto balance`
        : undefined,
    onAutoEnvironment: input.autoAvailable
      ? () => {
          if (autoPlaced) return;
          void setAutoPlaced(true).then((saved) => {
            if (saved) followAutoThreads(thread.environmentId);
          });
        }
      : undefined,
    onEnvironmentChange: (target: EnvironmentId) => {
      if (target !== thread.environmentId) {
        void moveTo(target);
      } else if (autoPlaced) {
        void setAutoPlaced(false);
      }
    },
  };
}
