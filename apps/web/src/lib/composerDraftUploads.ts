import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import {
  type DraftId,
  queuedRunEditDraftId,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "../composerDraftStore";
import { questionAttachmentDraftPrefix } from "../questionAttachments";
import { releaseDraftAttachments } from "./attachmentUploadQueue";

function releaseKeys(keys: Set<string>): void {
  const { draftsByThreadKey } = useComposerDraftStore.getState();
  for (const key of keys) {
    const draft = draftsByThreadKey[key];
    if (draft && (draft.images.length > 0 || draft.files.length > 0)) {
      releaseDraftAttachments([...draft.images, ...draft.files]);
    }
  }
}

function addThreadKeys(keys: Set<string>, draftKeys: string[], ref: ScopedThreadRef): void {
  keys.add(scopedThreadKey(ref));
  const edit = queuedRunEditDraftId(ref, "");
  const question = questionAttachmentDraftPrefix(ref.environmentId, ref.threadId);
  for (const key of draftKeys) {
    // Run ids are URI-encoded, so a further ":" means a thread whose id extends this one's.
    if ((key.startsWith(edit) && !key.includes(":", edit.length)) || key.startsWith(question)) {
      keys.add(key);
    }
  }
}

export function releaseComposerDraftUploads(target: ScopedThreadRef | DraftId): void {
  const store = useComposerDraftStore.getState();
  const keys = new Set<string>();
  const resolved = resolveComposerDraftKey(store, target);
  if (resolved) keys.add(resolved);
  const ref = typeof target === "string" ? store.draftThreadsByThreadKey[target] : target;
  if (ref) addThreadKeys(keys, Object.keys(store.draftsByThreadKey), ref);
  releaseKeys(keys);
}

export function releaseProjectDraftUploads(
  projectRef: ScopedProjectRef,
  projectThreadRefs: ReadonlyArray<ScopedThreadRef> = [],
): void {
  const store = useComposerDraftStore.getState();
  const draftKeys = Object.keys(store.draftsByThreadKey);
  const keys = new Set<string>();
  for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
    if (
      session.environmentId === projectRef.environmentId &&
      session.projectId === projectRef.projectId
    ) {
      keys.add(draftKey);
      addThreadKeys(keys, draftKeys, session);
    }
  }
  for (const ref of projectThreadRefs) addThreadKeys(keys, draftKeys, ref);
  releaseKeys(keys);
}
