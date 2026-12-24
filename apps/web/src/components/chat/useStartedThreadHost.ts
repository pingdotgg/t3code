import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { followAutoThreads } from "../../lib/autoPlacementMigration";
import { readEnvironment } from "../../state/environments";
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
const isThreadHandoffError = Schema.is(ThreadHandoffError);

/**
 * The host picker for a thread that has started: picking a machine moves the thread there and
 * pins it, picking the machine it is on pins it in place, and Auto hands it back to load
 * balancing. Mid-turn, the move waits for the turn to end, as a model picked then applies from
 * the next turn; picking again changes or drops it. Null when the thread cannot move.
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
  const cancelMove = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const waiting = thread?.handoff?.state === "pending" ? thread.handoff : null;
  if (
    thread === null ||
    !input.envLocked ||
    !input.hasMultipleEnvironments ||
    !canMove ||
    thread.archivedAt !== null ||
    thread.lineage.relationshipToParent === "subagent" ||
    (waiting === null && !threadCanStartHandoff(thread.handoff))
  ) {
    return null;
  }
  const autoPlaced = thread.autoPlaced === true;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);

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

  /** Drops the move waiting for this turn to end, if there is one. */
  const keepHere = async () => {
    if (waiting === null) return true;
    const result = await cancelMove({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });
    if (result._tag === "Success") return true;
    if (isAtomCommandInterrupted(result)) return false;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not cancel the move`,
        description: failureMessage(squashAtomCommandFailure(result)),
      }),
    );
    return false;
  };

  const moveTo = async (target: EnvironmentId) => {
    if (!(await keepHere())) return;
    const started = await startMove({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, environmentId: target },
    });
    if (started._tag !== "Failure" || isAtomCommandInterrupted(started)) return;
    const error = squashAtomCommandFailure(started);
    // Only the project there is left to choose; the dialog asks for it.
    if (isThreadHandoffError(error) && error.reason === "project_required") {
      openThreadHandoffDialog(threadRef, target);
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not move the thread to ${{ machine: readEnvironment(target)?.label ?? target }}`,
        description: failureMessage(error),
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
          if (autoPlaced && waiting === null) return;
          void keepHere().then(async (kept) => {
            if (!kept || autoPlaced) return;
            if (await setAutoPlaced(true)) followAutoThreads(thread.environmentId);
          });
        }
      : undefined,
    onEnvironmentChange: (target: EnvironmentId) => {
      if (target === waiting?.environmentId) return;
      if (target !== thread.environmentId) {
        void moveTo(target);
        return;
      }
      void keepHere().then((kept) => {
        if (kept && autoPlaced) void setAutoPlaced(false);
      });
    },
  };
}
