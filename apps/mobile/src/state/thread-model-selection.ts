import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { applyRuntimeModePick } from "@t3tools/client-runtime/state/runtime-mode-pick";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";

import { rootNavigationRef } from "../lib/rootNavigation";
import { scopedThreadKey } from "../lib/scopedEntities";
import * as Dialog from "../components/ui/Dialog";
import { type M, msg } from "gt-react-native";
import { appAtomRegistry } from "./atom-registry";
import { activeComposerDraftKey, getQueuedRunEdit, isQueuedRunEditSaving } from "./queued-run-edit";
import { readEnvironmentScope } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells, threadEnvironment } from "./threads";
import {
  getComposerDraftSnapshot,
  releaseComposerDraftModelSelection,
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

/**
 * Sets an existing thread's permission pick on the thread; see `applyRuntimeModePick`. Without a
 * pick, it takes up the one the thread's draft kept through a restart, if any.
 */
export function selectThreadRuntimeMode(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  made: RuntimeMode | null,
  m: M,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  if (made) updateComposerDraftSettings(threadKey, { runtimeMode: made });
  const held = () => getComposerDraftSnapshot(threadKey).runtimeMode;
  const pick = held();
  if (!pick) return;
  applyRuntimeModePick({
    registry: appAtomRegistry,
    threadRef: ref,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    shellStateAtom: environmentShell.stateValueAtom,
    pick,
    resumed: made === null,
    held,
    release: () => updateComposerDraftSettings(threadKey, { runtimeMode: undefined }),
    save: (command) =>
      runAtomCommand(appAtomRegistry, threadEnvironment.setRuntimeMode, command, {
        label: "change permissions",
      }),
    sentWithNextMessage: true,
    tell: (kind, title, description) => {
      const shown = rootNavigationRef.getCurrentRoute()?.params as
        | { threadId?: string }
        | undefined;
      // A resumed pick can speak after its thread left the screen.
      if (made || kind === "error" || shown?.threadId === ref.threadId)
        Dialog.alert(title, description);
    },
    m,
  });
}
