import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { readEnvironmentScope } from "../../state/session";
import { threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import {
  composerDraftsLoadedAtom,
  getComposerDraftSnapshot,
} from "../../state/use-composer-drafts";

export function isUnusedSideChat(
  ref: ScopedThreadRef,
  latestUserMessageAt: string | null,
): boolean {
  if (latestUserMessageAt !== null) return false;
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const queued = appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)[threadKey];
  if ((queued?.length ?? 0) > 0) return false;
  const draft = getComposerDraftSnapshot(threadKey);
  return (
    draft.text.trim().length === 0 &&
    draft.attachments.length === 0 &&
    (draft.context?.records.length ?? 0) === 0
  );
}

/** Closing an unused side chat discards it, as closing its tab does on web. */
export function discardUnusedSideChat(ref: ScopedThreadRef): boolean {
  // Closing can proceed immediately. Do not schedule a delete that could run after a reopen.
  if (!appAtomRegistry.get(composerDraftsLoadedAtom) || !threadOutboxManager.isLoaded())
    return false;
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  if (shell?.lineage.sideChat !== true || !isUnusedSideChat(ref, shell.latestUserMessageAt))
    return false;
  if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return false;
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.delete,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId, onlyIfUnused: true } },
    { label: "side chat discard", reportFailure: false },
  );
  return true;
}
