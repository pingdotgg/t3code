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

export function normalizePopoutWindowState(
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

export function toPopoutWindowStateDocument(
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
