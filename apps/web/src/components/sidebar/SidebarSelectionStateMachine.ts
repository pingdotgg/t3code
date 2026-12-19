export type SidebarSelectionPhase = "idle" | "selecting" | "confirming" | "executing";

export interface SidebarSelectionFsmState {
  readonly phase: SidebarSelectionPhase;
  readonly selectedKeys: ReadonlySet<string>;
  readonly anchorKey: string | null;
  readonly revision: number;
  readonly activeBatchKeys: ReadonlySet<string> | null;
  readonly confirmationAction: "delete" | null;
  readonly permissionGranted: boolean;
}

export const INITIAL_SIDEBAR_SELECTION_FSM: SidebarSelectionFsmState = {
  phase: "idle",
  selectedKeys: new Set(),
  anchorKey: null,
  revision: 0,
  activeBatchKeys: null,
  confirmationAction: null,
  permissionGranted: true,
};

export type SidebarSelectionEvent =
  | { readonly type: "enter_selection"; readonly initialKeys?: readonly string[] }
  | { readonly type: "toggle"; readonly key: string }
  | { readonly type: "select_all"; readonly keys: readonly string[] }
  | { readonly type: "deselect_all" }
  | { readonly type: "clear" }
  | { readonly type: "set_permission"; readonly granted: boolean }
  | { readonly type: "request_confirm"; readonly action: "delete" }
  | { readonly type: "cancel_confirm" }
  | { readonly type: "start_batch" }
  | { readonly type: "finish_batch"; readonly removedKeys: ReadonlySet<string> };

/** Explicit FSM governing sidebar multi-select, confirmations, permission revocation, and bulk batches. */
export function transitionSidebarSelection(
  state: SidebarSelectionFsmState,
  event: SidebarSelectionEvent,
): SidebarSelectionFsmState {
  switch (event.type) {
    case "enter_selection": {
      if (event.initialKeys !== undefined) {
        const next = new Set(event.initialKeys);
        return {
          ...state,
          phase: state.phase === "executing" ? "executing" : "selecting",
          selectedKeys: next,
          anchorKey: event.initialKeys.at(-1) ?? null,
          revision: state.revision + 1,
        };
      }
      if (state.phase === "idle") {
        return { ...state, phase: "selecting" };
      }
      return state;
    }
    case "toggle": {
      const next = new Set(state.selectedKeys);
      const nextBatch = state.activeBatchKeys === null ? null : new Set(state.activeBatchKeys);
      if (next.has(event.key)) {
        next.delete(event.key);
        // Detach toggled-off keys so a subsequent re-select isn't cleared when the earlier batch ends.
        nextBatch?.delete(event.key);
      } else {
        next.add(event.key);
      }
      return {
        ...state,
        phase: state.phase === "idle" ? "selecting" : state.phase,
        selectedKeys: next,
        activeBatchKeys: nextBatch,
        anchorKey: next.has(event.key)
          ? event.key
          : state.anchorKey === event.key
            ? null
            : state.anchorKey,
        revision: state.revision + 1,
      };
    }
    case "select_all":
      return {
        ...state,
        phase: state.phase === "idle" ? "selecting" : state.phase,
        selectedKeys: new Set(event.keys),
        activeBatchKeys: state.activeBatchKeys === null ? null : new Set(),
        anchorKey: event.keys.at(-1) ?? null,
        revision: state.revision + 1,
      };
    case "deselect_all":
      return {
        ...state,
        phase: state.phase === "executing" ? "executing" : "selecting",
        selectedKeys: new Set(),
        activeBatchKeys: state.activeBatchKeys === null ? null : new Set(),
        anchorKey: null,
        confirmationAction: null,
        revision: state.revision + 1,
      };
    case "clear":
      if (state.phase === "executing") return state;
      return {
        ...state,
        phase: "idle",
        selectedKeys: new Set(),
        anchorKey: null,
        confirmationAction: null,
        revision: state.revision + 1,
      };
    case "set_permission":
      return {
        ...state,
        permissionGranted: event.granted,
        confirmationAction: event.granted ? state.confirmationAction : null,
        phase: !event.granted && state.phase === "confirming" ? "selecting" : state.phase,
      };
    case "request_confirm": {
      if (
        !state.permissionGranted ||
        state.selectedKeys.size === 0 ||
        state.phase === "confirming" ||
        state.phase === "executing"
      ) {
        return state;
      }
      return { ...state, phase: "confirming", confirmationAction: event.action };
    }
    case "cancel_confirm":
      if (state.phase !== "confirming") return state;
      return { ...state, phase: "selecting", confirmationAction: null };
    case "start_batch": {
      if (
        !state.permissionGranted ||
        state.selectedKeys.size === 0 ||
        state.phase === "executing"
      ) {
        return state;
      }
      return {
        ...state,
        phase: "executing",
        activeBatchKeys: new Set(state.selectedKeys),
        confirmationAction: null,
      };
    }
    case "finish_batch": {
      if (state.phase !== "executing" || state.activeBatchKeys === null) return state;
      const remaining = new Set<string>();
      for (const key of state.selectedKeys) {
        if (!state.activeBatchKeys.has(key) || !event.removedKeys.has(key)) {
          remaining.add(key);
        }
      }
      const nextAnchor =
        state.anchorKey !== null && remaining.has(state.anchorKey) ? state.anchorKey : null;
      // Preserve newer selections and keep empty selection mode open after an earlier batch finishes.
      return {
        ...state,
        phase: "selecting",
        selectedKeys: remaining,
        anchorKey: nextAnchor,
        activeBatchKeys: null,
        confirmationAction: null,
      };
    }
  }
}

export function validateSidebarSelectionInvariants(state: SidebarSelectionFsmState): boolean {
  if (state.phase === "executing" && state.activeBatchKeys === null) return false;
  if (state.phase !== "executing" && state.activeBatchKeys !== null) return false;
  if (
    state.phase === "confirming" &&
    (state.confirmationAction === null || !state.permissionGranted)
  ) {
    return false;
  }
  if (state.phase !== "confirming" && state.confirmationAction !== null) return false;
  return true;
}
