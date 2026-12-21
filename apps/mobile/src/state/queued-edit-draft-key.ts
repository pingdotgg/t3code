import { QUEUED_EDIT_DRAFT_MARKER } from "@t3tools/client-runtime/state/queued-edit-draft-key";

export { queuedEditDraftKey } from "@t3tools/client-runtime/state/queued-edit-draft-key";

export function isQueuedEditDraftKey(draftKey: string): boolean {
  return draftKey.includes(QUEUED_EDIT_DRAFT_MARKER);
}
