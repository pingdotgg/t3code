export interface NativePasteDecodeState {
  readonly totalPending: number;
  readonly ownerKey: string | null;
  readonly draftKey: string | null;
  /** True when untagged native decodes from different owners or drafts overlap in flight. */
  readonly tainted: boolean;
  readonly countsByOwner: Readonly<Record<string, number>>;
}

export const EMPTY_NATIVE_PASTE_DECODE_STATE: NativePasteDecodeState = {
  totalPending: 0,
  ownerKey: null,
  draftKey: null,
  tainted: false,
  countsByOwner: {},
};

export function adjustScopedCountRecord(
  current: Readonly<Record<string, number>>,
  ownerKey: string,
  delta: number,
): Readonly<Record<string, number>> {
  const prev = current[ownerKey] ?? 0;
  const next = Math.max(0, prev + delta);
  if (next === prev) return current;
  if (next === 0) {
    const { [ownerKey]: _, ...rest } = current;
    return rest;
  }
  return { ...current, [ownerKey]: next };
}

export function applyNativePasteDecodeDelta(
  state: NativePasteDecodeState,
  delta: number,
  ownerKey: string,
  draftKey: string,
): NativePasteDecodeState {
  if (delta === 0) return state;
  if (delta > 0) {
    if (state.totalPending === 0) {
      return {
        totalPending: delta,
        ownerKey,
        draftKey,
        tainted: false,
        countsByOwner: adjustScopedCountRecord({}, ownerKey, delta),
      };
    }
    const tainted = state.tainted || state.ownerKey !== ownerKey || state.draftKey !== draftKey;
    return {
      totalPending: state.totalPending + delta,
      ownerKey: state.ownerKey,
      draftKey: state.draftKey,
      tainted,
      countsByOwner: adjustScopedCountRecord(state.countsByOwner, ownerKey, delta),
    };
  }
  const nextTotal = Math.max(0, state.totalPending + delta);
  if (nextTotal === 0) {
    return EMPTY_NATIVE_PASTE_DECODE_STATE;
  }
  if (!state.tainted && state.ownerKey !== null) {
    return {
      ...state,
      totalPending: nextTotal,
      countsByOwner: adjustScopedCountRecord(state.countsByOwner, state.ownerKey, delta),
    };
  }
  // Native completion deltas carry no batch ID; stay tainted until every in-flight decode settles.
  return {
    ...state,
    totalPending: nextTotal,
  };
}

export function shouldAcceptNativePasteImages(
  state: NativePasteDecodeState,
  ownerKey: string,
  draftKey: string,
): boolean {
  // Synchronous pastes emit onPasteImages directly without an onPasteImagesPending epoch.
  if (state.totalPending === 0) return true;
  return !state.tainted && state.ownerKey === ownerKey && state.draftKey === draftKey;
}
