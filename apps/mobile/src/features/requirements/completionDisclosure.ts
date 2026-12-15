export interface CompletionDisclosureOverride {
  readonly forRequired: boolean;
  readonly open: boolean;
}

/** Keeps a user toggle only while the required-state flag it was made for still applies. */
export function completionDisclosureOpen(
  override: CompletionDisclosureOverride | null,
  needsCompletionState: boolean,
): boolean {
  return override?.forRequired === needsCompletionState ? override.open : needsCompletionState;
}
