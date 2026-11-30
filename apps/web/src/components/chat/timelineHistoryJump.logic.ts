import { isMacPlatform } from "@t3tools/shared/keybindings";

export type TimelineJumpAction = "up" | "down" | "prevent-only" | "ignore";

export interface TimelineJumpKeyInput {
  readonly platform: string;
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  readonly keyCode?: number;
  readonly repeat: boolean;
  readonly consumed: boolean;
  readonly defaultPrevented: boolean;
  readonly targetInScrollNode: boolean;
  readonly targetIsDocumentBody: boolean;
  readonly inSideChatPane: boolean;
  readonly scrollNodeBlockedByAncestor: boolean;
  readonly blockedByFloatingLayer: boolean;
  readonly editableFocused: boolean;
  readonly terminalFocused: boolean;
  readonly previewFocused: boolean;
  readonly commandPaletteOpen: boolean;
  readonly modelPickerOpen: boolean;
  readonly fullscreenAppOpen: boolean;
  readonly innerScrollerConsumes: boolean;
  readonly customShortcutMatched: boolean;
}

export function classifyTimelineJumpKeyDown(input: TimelineJumpKeyInput): TimelineJumpAction {
  if (
    !isMacPlatform(input.platform) ||
    (input.key !== "ArrowUp" && input.key !== "ArrowDown") ||
    !input.metaKey ||
    input.ctrlKey ||
    input.altKey ||
    input.shiftKey ||
    input.isComposing ||
    input.keyCode === 229 ||
    input.consumed ||
    input.defaultPrevented ||
    (!input.targetInScrollNode && (!input.targetIsDocumentBody || input.inSideChatPane)) ||
    input.scrollNodeBlockedByAncestor ||
    input.blockedByFloatingLayer ||
    input.editableFocused ||
    input.terminalFocused ||
    input.previewFocused ||
    input.commandPaletteOpen ||
    input.modelPickerOpen ||
    input.fullscreenAppOpen ||
    (input.targetInScrollNode && input.innerScrollerConsumes) ||
    input.customShortcutMatched
  ) {
    return "ignore";
  }
  if (input.repeat) {
    return "prevent-only";
  }
  return input.key === "ArrowUp" ? "up" : "down";
}

export interface HistoryControlsSnapshot {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

export type TimelineHistoryTopJumpState =
  | { readonly phase: "idle" }
  | {
      readonly phase: "armed";
      readonly identity: string;
      readonly initialFirstRowId: string | null;
      readonly awaitsPromise: boolean;
    }
  | {
      readonly phase: "loading";
      readonly identity: string;
    }
  | {
      readonly phase: "settling";
      readonly identity: string;
    };

export interface HistoryTopJumpSnapshot {
  readonly identity: string;
  readonly firstRowId: string | null;
  readonly historyControls: HistoryControlsSnapshot | undefined;
}

export const IDLE_HISTORY_TOP_JUMP: TimelineHistoryTopJumpState = { phase: "idle" };

export function canTriggerHistoryLoadEarlier(
  historyControls: HistoryControlsSnapshot | undefined,
): boolean {
  return (
    historyControls !== undefined && historyControls.hasMoreHistory && !historyControls.loading
  );
}

export function armHistoryTopJump(input: {
  readonly identity: string;
  readonly initialFirstRowId: string | null;
  readonly awaitsPromise: boolean;
}): TimelineHistoryTopJumpState {
  return {
    phase: "armed",
    identity: input.identity,
    initialFirstRowId: input.initialFirstRowId,
    awaitsPromise: input.awaitsPromise,
  };
}

export function syncHistoryTopJump(
  state: TimelineHistoryTopJumpState,
  snapshot: HistoryTopJumpSnapshot,
): TimelineHistoryTopJumpState {
  if (state.phase === "idle") return state;
  if (state.identity !== snapshot.identity) return IDLE_HISTORY_TOP_JUMP;

  const { historyControls } = snapshot;
  if (state.phase === "armed") {
    if (historyControls?.loading === true) {
      return { phase: "loading", identity: state.identity };
    }
    if (historyControls?.error != null) {
      return IDLE_HISTORY_TOP_JUMP;
    }
    if (
      snapshot.firstRowId !== state.initialFirstRowId ||
      historyControls === undefined ||
      !historyControls.hasMoreHistory
    ) {
      return { phase: "settling", identity: state.identity };
    }
    return state;
  }

  if (state.phase === "loading") {
    if (historyControls?.loading === true) return state;
    if (historyControls?.error != null) return IDLE_HISTORY_TOP_JUMP;
    return { phase: "settling", identity: state.identity };
  }

  // A serialized history queue can start the real page fetch after settling began.
  if (historyControls?.loading === true) {
    return { phase: "loading", identity: state.identity };
  }
  return state;
}

export function resolveArmedPromiseSettled(
  state: TimelineHistoryTopJumpState,
  snapshot: HistoryTopJumpSnapshot,
): TimelineHistoryTopJumpState {
  if (state.phase !== "armed" || state.identity !== snapshot.identity) return state;
  if (snapshot.historyControls?.loading === true) {
    return { phase: "loading", identity: state.identity };
  }
  if (snapshot.historyControls?.error != null) return IDLE_HISTORY_TOP_JUMP;
  return { phase: "settling", identity: state.identity };
}

export function resolveArmedEscapeHatch(
  state: TimelineHistoryTopJumpState,
  snapshot: HistoryTopJumpSnapshot,
): TimelineHistoryTopJumpState {
  if (state.phase !== "armed" || state.awaitsPromise || state.identity !== snapshot.identity) {
    return state;
  }
  if (snapshot.historyControls?.loading === true) {
    return { phase: "loading", identity: state.identity };
  }
  if (snapshot.historyControls?.error != null) return IDLE_HISTORY_TOP_JUMP;
  return { phase: "settling", identity: state.identity };
}

export function shouldReleaseFollowForTopJump(input: {
  readonly hasMoreHistory: boolean;
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly isAtEnd: boolean | undefined;
}): boolean {
  return (
    input.hasMoreHistory ||
    input.scrollTop > 0 ||
    input.scrollHeight > input.clientHeight + 1 ||
    input.isAtEnd === false
  );
}
