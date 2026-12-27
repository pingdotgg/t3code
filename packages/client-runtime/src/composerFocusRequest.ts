let requestedDraftKey: string | null = null;

/** Asks the composer that shows `draftKey` to take focus once its screen is in front. */
export function requestComposerFocus(draftKey: string): void {
  requestedDraftKey = draftKey;
}

/** True once per request, for the composer showing the draft it named. */
export function takeComposerFocusRequest(draftKey: string): boolean {
  if (requestedDraftKey !== draftKey) return false;
  requestedDraftKey = null;
  return true;
}
