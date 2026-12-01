import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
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
import { serverEnvironment } from "./server";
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

const latestRuntimeModePickByThreadKey = new Map<string, Promise<void>>();

/**
 * Sets an existing thread's permission pick on the thread, so any next turn runs with it. A pick
 * is sent after the picks before it, so the last one is the mode the thread ends on; the cached
 * thread cannot stand in for that order, because it lags picks still in flight.
 */
export function selectThreadRuntimeMode(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  runtimeMode: RuntimeMode,
): Promise<void> {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  updateComposerDraftSettings(threadKey, { runtimeMode });
  // A server without `runtimeModePick` would end a running turn; the pick waits for a send there.
  if (
    !appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)) ||
    appAtomRegistry.get(serverEnvironment.configValueAtom(ref.environmentId))?.environment
      .capabilities.runtimeModePick !== true
  ) {
    return Promise.resolve();
  }
  const pick: Promise<void> = (
    latestRuntimeModePickByThreadKey.get(threadKey) ?? Promise.resolve()
  ).then(async () => {
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.setRuntimeMode,
      {
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, runtimeMode, keepRunningTurn: true },
      },
      { label: "change permissions", reportFailure: true, reportDefect: true },
    );
    // The thread's own mode shows once the last pick is settled, whether it was taken or not.
    if (latestRuntimeModePickByThreadKey.get(threadKey) === pick) {
      latestRuntimeModePickByThreadKey.delete(threadKey);
      releaseComposerDraftRuntimeMode(threadKey, runtimeMode);
    }
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not change permissions")),
        m(
          msg("This thread keeps its current permissions. {detail}", {
            detail: errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          }),
        ),
      );
    }
  });
  latestRuntimeModePickByThreadKey.set(threadKey, pick);
  return pick;
}
