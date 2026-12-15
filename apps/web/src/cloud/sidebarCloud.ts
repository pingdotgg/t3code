import { useAtomValue } from "@effect/atom-react";
import {
  type CloudMachineStatus,
  cloudMachineStatus,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import {
  type ComposerThreadDraftState,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import type { MessageResolver } from "../i18n/messages";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";

export { environmentAllowsThreadSettlement } from "@t3tools/client-runtime/state/thread-settled";
export { useEnvironment } from "../state/environments";
export { useThreadRefs } from "../state/entities";
export { draftSessionHasInvestedWork } from "./draftInvestedWork";
export { provisionedSandboxFor } from "./provisionedSandboxLeases";
export { useCloudThreadActions } from "./useCloudThreadActions";

/** Whether a thread's cloud machine is gone for good, so it can only be settled or deleted here. */
export function isEnvironmentMachineGone(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))?.connection
      ?.blockedReason === "workspace-missing"
  );
}

/** The composer a draft row shows when its first cloud send already cleared the composer. */
export const EMPTY_SIDEBAR_COMPOSER: ComposerThreadDraftState = {
  prompt: "",
  images: [],
  files: [],
  nonPersistedImageIds: [],
  persistedAttachments: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
  threadContexts: [],
  environmentContexts: [],
  replyTo: null,
  modelSelectionByProvider: {},
  activeProvider: null,
  runtimeMode: null,
  interactionMode: null,
};

/**
 * Discards a sidebar draft row. A cloud first send clears the composer before its draft settles,
 * which leaves `discardComposerDraft` nothing to undo, so that row's session is dropped directly.
 */
export function discardDraftRow(draftId: DraftId): void {
  const store = useComposerDraftStore.getState();
  if (store.getComposerDraft(draftId) === null) {
    store.clearDraftThread(draftId);
    return;
  }
  discardComposerDraft(draftId);
}

/**
 * A cloud first-send keeps its draft until the local send settles, which can trail the box's
 * thread by a minute. Once that thread exists, its own row stands for the chat and the draft
 * gets none.
 */
export function isCloudSendThreadListed(
  session: DraftSessionState,
  knownThreadKeys: ReadonlySet<string>,
): boolean {
  return (
    session.pendingEnvironmentSend != null &&
    knownThreadKeys.has(scopedThreadKey(scopeThreadRef(session.environmentId, session.threadId)))
  );
}

// A first send stays a draft row until its thread exists, so while it is in
// flight the row names that step. A ready send only goes out from its open
// ChatView, and a failed turn start leaves the phase at ready, so a parked
// ready send is still unsent.
export function sidebarDraftStatusLabel(
  session: DraftSessionState,
  isOpen: boolean,
  resolve: MessageResolver = mSource,
): string {
  switch (session.pendingEnvironmentSend?.phase) {
    case "creating":
    case "pairing":
    case "loading-project":
      return resolve(msg("Starting cloud machine…"));
    case "ready":
      return isOpen ? resolve(msg("Sending…")) : resolve(msg("Unsent draft"));
    default:
      return resolve(msg("Unsent draft"));
  }
}

/** Whether a chat's cloud machine is asleep, waking or updating; null while awake or not a box. */
export function useCloudMachineStatus(
  environmentId: EnvironmentId,
  connection: EnvironmentConnectionPresentation | undefined,
): CloudMachineStatus | null {
  const machine = useAtomValue(environmentCatalog.cloudMachineAtom(environmentId));
  return cloudMachineStatus(machine ?? undefined, connection?.phase);
}
