import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";

import { scopedThreadKey } from "../lib/scopedEntities";
import * as Dialog from "../components/ui/Dialog";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "./atom-registry";
import { activeComposerDraftKey, getQueuedRunEdit, isQueuedRunEditSaving } from "./queued-run-edit";
import { readEnvironmentScope } from "./session";
import { environmentThreadShells, threadEnvironment } from "./threads";
import {
  releaseComposerDraftModelSelection,
  releaseComposerDraftRuntimeMode,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

/** Sets an existing thread's pick on the thread, so any next turn runs on it. */
export function selectThreadModel(
  ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly draftKey?: string;
  },
  value: ModelSelection,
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
    } else {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not apply model selection")),
        m(
          msg("This model pick was not saved. {detail}", {
            detail: errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          }),
        ),
      );
    }
  });
}

/**
 * Sets an idle thread's permissions now, so turns started over MCP or the CLI run with them.
 * A pick during a run is refused: switching can restart the session and end the turn.
 */
export function selectThreadRuntimeMode(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  runtimeMode: RuntimeMode,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (thread && thread.runtimeMode !== runtimeMode && threadRuntimeIsActive(thread.runtime)) {
    Dialog.alert(
      m(msg("Permissions can change when this turn ends")),
      m(msg("Changing them now could stop the running turn.")),
    );
    return;
  }
  updateComposerDraftSettings(threadKey, { runtimeMode });
  if (thread?.runtimeMode === runtimeMode) {
    releaseComposerDraftRuntimeMode(threadKey, runtimeMode);
    return;
  }
  if (!thread || !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return;
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setRuntimeMode,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId, runtimeMode } },
    { label: "change permissions", reportFailure: true, reportDefect: true },
  ).then((result) => {
    if (result._tag === "Success") {
      releaseComposerDraftRuntimeMode(threadKey, runtimeMode);
    } else {
      // The picker goes back to the mode the server still enforces.
      releaseComposerDraftRuntimeMode(threadKey, runtimeMode);
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not change permissions")),
        m(
          msg("The thread keeps its current permissions. {detail}", {
            detail: errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          }),
        ),
      );
    }
  });
}
