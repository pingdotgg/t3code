import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ThreadId,
} from "@t3tools/contracts";

import { deliveredModelPickApplies } from "@t3tools/client-runtime/state/thread-workflows";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { scopedThreadKey } from "../lib/scopedEntities";
import * as Dialog from "../components/ui/Dialog";
import { type M, msg } from "gt-react-native";
import { appAtomRegistry } from "./atom-registry";
import { activeComposerDraftKey, getQueuedRunEdit, isQueuedRunEditSaving } from "./queued-run-edit";
import { readEnvironmentScope } from "./session";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads";
import {
  composerDraftDeliveredModelPickAtom,
  releaseComposerDraftModelSelection,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

const NO_DELIVERED_MODEL_PICK = Atom.make<ModelSelection | undefined>(undefined);
const deliveredModelPickAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const delivered = get(composerDraftDeliveredModelPickAtom(threadKey));
    const ref = delivered ? parseScopedThreadKey(threadKey) : null;
    return delivered &&
      ref &&
      deliveredModelPickApplies(delivered, {
        sequence: get(environmentThreadDetails.sequenceAtom(ref)),
        workflow: get(environmentThreadDetails.queueWorkflowAtom(ref)),
      })
      ? delivered.selection
      : undefined;
  }),
);

/**
 * A pick already sent to this thread whose message still waits to start: the composer keeps
 * showing and sending it, so a follow-up runs on the pick rather than the model it replaces.
 */
export function useDeliveredModelPick(threadKey: string | null): ModelSelection | undefined {
  return useAtomValue(
    threadKey === null ? NO_DELIVERED_MODEL_PICK : deliveredModelPickAtom(threadKey),
  );
}

/** Sets an existing thread's pick on the thread, so any next turn runs on it. */
export function selectThreadModel(
  ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly draftKey?: string;
  },
  value: ModelSelection,
  m: M,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  // Its own object, so an older reply for an equal pick cannot release this one.
  const modelSelection = { ...value };
  const draftKey = activeComposerDraftKey(
    threadKey,
    ref.draftKey ?? threadKey,
    getQueuedRunEdit(threadKey),
  );
  if (draftKey !== threadKey && isQueuedRunEditSaving(threadKey)) return;
  updateComposerDraftSettings(draftKey, { modelSelection });
  if (draftKey !== threadKey) return;
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  // Another instance replaces the live session, which may hold an open question; that pick
  // still waits for a sent message.
  if (
    thread?.modelSelection.instanceId !== modelSelection.instanceId ||
    !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
  ) {
    return;
  }
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setModelSelection,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId, modelSelection } },
    { label: "change model", reportFailure: true, reportDefect: true },
  ).then((result) => {
    // Released on the reply, so a later change from another client shows.
    if (result._tag === "Success") {
      releaseComposerDraftModelSelection(threadKey, modelSelection);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not apply model selection")),
        m(
          msg`This model pick was not saved. ${{ detail: errorDisplayMessage(error, m) ?? m(msg("Try again.")) }}`,
        ),
      );
    }
  });
}
