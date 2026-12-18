import type {
  FloatingBotGlassFrame,
  KeybindingShortcut,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";

export const FLOATING_BOT_PANEL_HEIGHT = 640;
export const FLOATING_BOT_CARD_WIDTH = 456;
export const FLOATING_BOT_CARD_INSET_X = 20;
export const FLOATING_BOT_CARD_BOTTOM_INSET = 24;
export const FLOATING_BOT_SHEET_HEIGHT = 580;
const FLOATING_BOT_HEADER_HEIGHT = 44;
const FLOATING_BOT_MIN_PILL_HEIGHT = 156;
const FLOATING_BOT_MAX_PILL_HEIGHT = 256;
export const FLOATING_BOT_DEFAULT_PILL_HEIGHT = 168;

export interface SpringState {
  x: number;
  v: number;
  target: number;
}

/**
 * Sub-stepped RK4 damped harmonic oscillator parameterized by Apple's damping ratio & response.
 * Returns true once both displacement and velocity have settled within sub-pixel thresholds.
 */
export function stepSpring(
  state: SpringState,
  dtSeconds: number,
  dampingRatio: number,
  responseSeconds: number,
): boolean {
  const dt = Math.min(0.05, Math.max(0, dtSeconds));
  const omega = (2 * Math.PI) / Math.max(0.08, responseSeconds);
  const stiffness = omega * omega;
  const damping = 2 * dampingRatio * omega;
  const subSteps = 4;
  const h = dt / subSteps;
  let x = state.x;
  let v = state.v;
  const target = state.target;
  for (let i = 0; i < subSteps; i++) {
    const a1 = -stiffness * (x - target) - damping * v;
    const x2 = x + v * (h * 0.5);
    const v2 = v + a1 * (h * 0.5);
    const a2 = -stiffness * (x2 - target) - damping * v2;
    const x3 = x + v2 * (h * 0.5);
    const v3 = v + a2 * (h * 0.5);
    const a3 = -stiffness * (x3 - target) - damping * v3;
    const x4 = x + v3 * h;
    const v4 = v + a3 * h;
    const a4 = -stiffness * (x4 - target) - damping * v4;
    x += (h / 6) * (v + 2 * v2 + 2 * v3 + v4);
    v += (h / 6) * (a1 + 2 * a2 + 2 * a3 + a4);
  }
  const settled = Math.abs(x - target) < 0.0008 && Math.abs(v) < 0.002;
  if (settled) {
    state.x = target;
    state.v = 0;
  } else {
    state.x = x;
    state.v = v;
  }
  return settled;
}

export interface FloatingBotVisuals {
  readonly topClip: number;
  readonly visibleHeight: number;
  readonly translateY: number;
  readonly scale: number;
  readonly opacity: number;
  readonly cornerRadius: number;
  readonly pillHeaderOpacity: number;
  readonly sheetHeaderOpacity: number;
  readonly chevronRotationDeg: number;
  readonly timelineOpacity: number;
  readonly timelineTopClip: number;
  readonly nativeFrame: FloatingBotGlassFrame;
}

export function clampFloatingBotPillHeight(composerOverlayHeight: number): number {
  return Math.round(
    Math.min(
      FLOATING_BOT_MAX_PILL_HEIGHT,
      Math.max(
        FLOATING_BOT_MIN_PILL_HEIGHT,
        composerOverlayHeight + FLOATING_BOT_HEADER_HEIGHT + 6,
      ),
    ),
  );
}

export function computeFloatingBotVisuals(input: {
  readonly open: number;
  readonly morph: number;
  readonly pillHeight: number;
  readonly sheetHeight?: number;
  readonly panelHeight?: number;
  readonly isDark: boolean;
  readonly reducedMotion: boolean;
}): FloatingBotVisuals {
  const sheetHeight = input.sheetHeight ?? FLOATING_BOT_SHEET_HEIGHT;
  const panelHeight = input.panelHeight ?? FLOATING_BOT_PANEL_HEIGHT;
  const open = Math.max(0, Math.min(1.06, input.open));
  const morph = Math.max(0, Math.min(1.04, input.morph));
  const clampedOpen = Math.max(0, Math.min(1, open));
  const clampedMorph = Math.max(0, Math.min(1, morph));

  const visibleHeight = Math.min(
    sheetHeight,
    Math.max(input.pillHeight, input.pillHeight + (sheetHeight - input.pillHeight) * morph),
  );
  const topClip = Math.max(0, sheetHeight - visibleHeight);
  const cornerRadius = 26 - 6 * clampedMorph;
  const translateY = input.reducedMotion ? 0 : (1 - open) * 28;
  const scale = input.reducedMotion ? 1 : 0.92 + 0.08 * open;
  const opacity = clampedOpen;

  const sheetBottom = panelHeight - FLOATING_BOT_CARD_BOTTOM_INSET;
  const scaledWidth = FLOATING_BOT_CARD_WIDTH * scale;
  const scaledHeight = visibleHeight * scale;
  const nativeX = FLOATING_BOT_CARD_INSET_X + (FLOATING_BOT_CARD_WIDTH - scaledWidth) / 2;
  const nativeY = sheetBottom + translateY - scaledHeight;

  return {
    topClip,
    visibleHeight,
    translateY,
    scale,
    opacity,
    cornerRadius,
    pillHeaderOpacity: Math.max(0, Math.min(1, 1 - clampedMorph * 2.1)),
    sheetHeaderOpacity: Math.max(0, Math.min(1, (clampedMorph - 0.22) * 1.9)),
    chevronRotationDeg: clampedMorph * 180,
    timelineOpacity: Math.max(0, Math.min(1, (clampedMorph - 0.08) * 1.45)),
    timelineTopClip: topClip,
    nativeFrame: {
      x: nativeX,
      y: nativeY,
      width: scaledWidth,
      height: scaledHeight,
      cornerRadius: cornerRadius * scale,
      opacity,
      isDark: input.isDark,
    },
  };
}

const ELECTRON_KEY_NAMES: Readonly<Record<string, string>> = {
  " ": "Space",
  space: "Space",
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  escape: "Escape",
  enter: "Return",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  "+": "Plus",
  plus: "Plus",
};

function shortcutToElectronAccelerator(shortcut: KeybindingShortcut): string | null {
  const parts: string[] = [];
  if (shortcut.modKey) parts.push("CommandOrControl");
  if (shortcut.metaKey) parts.push("Super");
  if (shortcut.ctrlKey) parts.push("Control");
  if (shortcut.altKey) parts.push("Alt");
  if (shortcut.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null;

  const rawKey = shortcut.key === " " ? " " : shortcut.key.trim();
  if (rawKey === "") return null;
  const lower = rawKey.toLowerCase();
  const mapped = ELECTRON_KEY_NAMES[lower] ?? (rawKey.length === 1 ? rawKey.toUpperCase() : rawKey);
  parts.push(mapped);
  return parts.join("+");
}

export function botToggleAcceleratorFromKeybindings(
  keybindings: ResolvedKeybindingsConfig,
): string | null {
  const rule = keybindings.findLast((entry) => entry.command === "bot.toggle");
  if (rule === undefined) return "Alt+`";
  return shortcutToElectronAccelerator(rule.shortcut);
}
