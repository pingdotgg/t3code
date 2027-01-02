import type { DesktopPopoutWindowKind } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const MIN_POPOUT_WINDOW_SIZE = {
  width: 360,
  height: 240,
} as const;

export const DEFAULT_POPOUT_WINDOW_SIZE: Record<
  DesktopPopoutWindowKind,
  { readonly width: number; readonly height: number }
> = {
  "right-panel": { width: 780, height: 860 },
  "terminal-drawer": { width: 960, height: 540 },
};

export const DesktopPopoutWindowBoundsSchema = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_POPOUT_WINDOW_SIZE.width)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_POPOUT_WINDOW_SIZE.height)),
});
export type DesktopPopoutWindowBounds = typeof DesktopPopoutWindowBoundsSchema.Type;

export const DesktopPopoutWindowBoundsDocument = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

export const DesktopPopoutWindowStateDocument = Schema.Struct({
  open: Schema.optionalKey(Schema.Boolean),
  bounds: Schema.optionalKey(Schema.NullOr(DesktopPopoutWindowBoundsDocument)),
  isMaximized: Schema.optionalKey(Schema.Boolean),
});
export type DesktopPopoutWindowStateDocument = typeof DesktopPopoutWindowStateDocument.Type;

export interface DesktopPopoutWindowState {
  readonly open: boolean;
  readonly bounds: DesktopPopoutWindowBounds | null;
  readonly isMaximized: boolean;
}

export interface DesktopPopoutWindowStatePatch {
  readonly open?: boolean;
  readonly bounds?: DesktopPopoutWindowBounds | null;
  readonly isMaximized?: boolean;
}

export const DEFAULT_POPOUT_WINDOW_STATE: DesktopPopoutWindowState = {
  open: false,
  bounds: null,
  isMaximized: false,
};

const decodePopoutWindowBounds = Schema.decodeUnknownOption(DesktopPopoutWindowBoundsSchema);
const popoutWindowBoundsEquivalence = Schema.toEquivalence(DesktopPopoutWindowBoundsSchema);

export function normalizePopoutWindowBounds(value: unknown): DesktopPopoutWindowBounds | null {
  return Option.getOrNull(decodePopoutWindowBounds(value));
}

function normalizePopoutWindowState(
  parsed: DesktopPopoutWindowStateDocument | undefined,
): DesktopPopoutWindowState {
  if (!parsed) return DEFAULT_POPOUT_WINDOW_STATE;
  const bounds = normalizePopoutWindowBounds(parsed.bounds);
  return {
    open: parsed.open === true,
    bounds,
    isMaximized: bounds !== null && parsed.isMaximized === true,
  };
}

function isDefaultPopoutWindowState(state: DesktopPopoutWindowState): boolean {
  return !state.open && state.bounds === null && !state.isMaximized;
}

function toPopoutWindowStateDocument(
  state: DesktopPopoutWindowState,
): DesktopPopoutWindowStateDocument | undefined {
  if (isDefaultPopoutWindowState(state)) return undefined;
  return {
    ...(state.open ? { open: true } : {}),
    ...(state.bounds !== null ? { bounds: state.bounds } : {}),
    ...(state.isMaximized ? { isMaximized: true } : {}),
  };
}

export function updatePopoutWindowState(
  current: DesktopPopoutWindowState,
  patch: DesktopPopoutWindowStatePatch,
): DesktopPopoutWindowState {
  const open = patch.open ?? current.open;
  const bounds = patch.bounds === undefined ? current.bounds : patch.bounds;
  const isMaximized = bounds !== null && (patch.isMaximized ?? current.isMaximized);
  const boundsUnchanged =
    current.bounds === bounds ||
    (current.bounds !== null &&
      bounds !== null &&
      popoutWindowBoundsEquivalence(current.bounds, bounds));
  if (current.open === open && boundsUnchanged && current.isMaximized === isMaximized) {
    return current;
  }
  return { open, bounds, isMaximized };
}

export type DesktopToolWindowKind = "git" | "git-diff";

export const MIN_TOOL_WINDOW_SIZE: Record<
  DesktopToolWindowKind,
  { readonly width: number; readonly height: number }
> = {
  git: { width: 900, height: 580 },
  "git-diff": { width: 720, height: 480 },
};

export const DEFAULT_TOOL_WINDOW_SIZE: Record<
  DesktopToolWindowKind,
  { readonly width: number; readonly height: number }
> = {
  git: { width: 1280, height: 820 },
  "git-diff": { width: 1200, height: 800 },
};

export const DesktopToolWindowStateDocument = Schema.Struct({
  bounds: Schema.optionalKey(Schema.NullOr(DesktopPopoutWindowBoundsDocument)),
  isMaximized: Schema.optionalKey(Schema.Boolean),
});
export type DesktopToolWindowStateDocument = typeof DesktopToolWindowStateDocument.Type;

export interface DesktopToolWindowState {
  readonly bounds: DesktopPopoutWindowBounds | null;
  readonly isMaximized: boolean;
}

export interface DesktopToolWindowStatePatch {
  readonly bounds?: DesktopPopoutWindowBounds | null;
  readonly isMaximized?: boolean;
}

export const DEFAULT_TOOL_WINDOW_STATE: DesktopToolWindowState = {
  bounds: null,
  isMaximized: false,
};

export function normalizeToolWindowBounds(
  kind: DesktopToolWindowKind,
  value: unknown,
): DesktopPopoutWindowBounds | null {
  const bounds = normalizePopoutWindowBounds(value);
  if (bounds === null) return null;
  const min = MIN_TOOL_WINDOW_SIZE[kind];
  return bounds.width >= min.width && bounds.height >= min.height ? bounds : null;
}

function normalizeToolWindowState(
  kind: DesktopToolWindowKind,
  parsed: DesktopToolWindowStateDocument | undefined,
): DesktopToolWindowState {
  if (!parsed) return DEFAULT_TOOL_WINDOW_STATE;
  const bounds = normalizeToolWindowBounds(kind, parsed.bounds);
  return {
    bounds,
    isMaximized: bounds !== null && parsed.isMaximized === true,
  };
}

function toToolWindowStateDocument(
  state: DesktopToolWindowState,
): DesktopToolWindowStateDocument | undefined {
  if (state.bounds === null && !state.isMaximized) return undefined;
  return {
    ...(state.bounds !== null ? { bounds: state.bounds } : {}),
    ...(state.isMaximized ? { isMaximized: true } : {}),
  };
}

export function updateToolWindowState(
  kind: DesktopToolWindowKind,
  current: DesktopToolWindowState,
  patch: DesktopToolWindowStatePatch,
): DesktopToolWindowState {
  const rawBounds = patch.bounds === undefined ? current.bounds : patch.bounds;
  const bounds = rawBounds === null ? null : normalizeToolWindowBounds(kind, rawBounds);
  const isMaximized = bounds !== null && (patch.isMaximized ?? current.isMaximized);
  const boundsUnchanged =
    current.bounds === bounds ||
    (current.bounds !== null &&
      bounds !== null &&
      popoutWindowBoundsEquivalence(current.bounds, bounds));
  if (boundsUnchanged && current.isMaximized === isMaximized) {
    return current;
  }
  return { bounds, isMaximized };
}

export interface DesktopAuxiliaryWindowStates {
  readonly rightPanelWindow: DesktopPopoutWindowState;
  readonly terminalDrawerWindow: DesktopPopoutWindowState;
  readonly gitWindow: DesktopToolWindowState;
  readonly gitDiffWindow: DesktopToolWindowState;
}

export interface DesktopAuxiliaryWindowStatesDocument {
  readonly rightPanelWindow?: DesktopPopoutWindowStateDocument;
  readonly terminalDrawerWindow?: DesktopPopoutWindowStateDocument;
  readonly gitWindow?: DesktopToolWindowStateDocument;
  readonly gitDiffWindow?: DesktopToolWindowStateDocument;
}

export function normalizeAuxiliaryWindowStates(parsed: {
  readonly rightPanelWindow?: DesktopPopoutWindowStateDocument | undefined;
  readonly terminalDrawerWindow?: DesktopPopoutWindowStateDocument | undefined;
  readonly gitWindow?: DesktopToolWindowStateDocument | undefined;
  readonly gitDiffWindow?: DesktopToolWindowStateDocument | undefined;
}): DesktopAuxiliaryWindowStates {
  return {
    rightPanelWindow: normalizePopoutWindowState(parsed.rightPanelWindow),
    terminalDrawerWindow: normalizePopoutWindowState(parsed.terminalDrawerWindow),
    gitWindow: normalizeToolWindowState("git", parsed.gitWindow),
    gitDiffWindow: normalizeToolWindowState("git-diff", parsed.gitDiffWindow),
  };
}

export function toAuxiliaryWindowStatesDocument(
  settings: DesktopAuxiliaryWindowStates,
): DesktopAuxiliaryWindowStatesDocument {
  const rightPanelWindow = toPopoutWindowStateDocument(settings.rightPanelWindow);
  const terminalDrawerWindow = toPopoutWindowStateDocument(settings.terminalDrawerWindow);
  const gitWindow = toToolWindowStateDocument(settings.gitWindow);
  const gitDiffWindow = toToolWindowStateDocument(settings.gitDiffWindow);
  return {
    ...(rightPanelWindow ? { rightPanelWindow } : {}),
    ...(terminalDrawerWindow ? { terminalDrawerWindow } : {}),
    ...(gitWindow ? { gitWindow } : {}),
    ...(gitDiffWindow ? { gitDiffWindow } : {}),
  };
}

export function patchPopoutWindowSettings<
  S extends Pick<DesktopAuxiliaryWindowStates, "rightPanelWindow" | "terminalDrawerWindow">,
>(settings: S, kind: DesktopPopoutWindowKind, patch: DesktopPopoutWindowStatePatch): S {
  const field = kind === "right-panel" ? "rightPanelWindow" : "terminalDrawerWindow";
  const next = updatePopoutWindowState(settings[field], patch);
  return next === settings[field] ? settings : { ...settings, [field]: next };
}

export function patchToolWindowSettings<
  S extends Pick<DesktopAuxiliaryWindowStates, "gitWindow" | "gitDiffWindow">,
>(settings: S, kind: DesktopToolWindowKind, patch: DesktopToolWindowStatePatch): S {
  const field = kind === "git" ? "gitWindow" : "gitDiffWindow";
  const next = updateToolWindowState(kind, settings[field], patch);
  return next === settings[field] ? settings : { ...settings, [field]: next };
}
