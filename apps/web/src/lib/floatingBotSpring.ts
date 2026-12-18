import type {
  FloatingBotGlassFrame,
  FloatingBotGlassRect,
  FloatingBotInteractiveRect,
  KeybindingShortcut,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";

import { effectiveShortcutsForCommand } from "../keybindings";

export const FLOATING_BOT_PANEL_WIDTH = 404;
export const FLOATING_BOT_COMPACT_PANEL_HEIGHT = 348;
export const FLOATING_BOT_EXPANDED_PANEL_HEIGHT = 584;
export const FLOATING_BOT_FADE_TOP_PX = 24;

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

export interface FloatingBotOpenVisuals {
  readonly translateY: number;
  readonly scale: number;
  readonly opacity: number;
}

export function computeFloatingBotOpenVisuals(
  open: number,
  reducedMotion: boolean,
): FloatingBotOpenVisuals {
  const clamped = Math.max(0, Math.min(1.06, open));
  const opacity = Math.max(0, Math.min(1, clamped));
  return {
    translateY: reducedMotion ? 0 : (1 - clamped) * 18,
    scale: reducedMotion ? 1 : 0.94 + 0.06 * clamped,
    opacity,
  };
}

export interface FloatingBotMeasuredElement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly cornerRadius: number;
  readonly opacity?: number;
  readonly role: "header" | "bubble" | "pending" | "composer";
}

export interface FloatingBotScrollClip {
  readonly top: number;
  readonly bottom: number;
  readonly fadeTopActive: boolean;
}

const MAX_FLOATING_BOT_GLASS_RECTS = 40;

export function buildFloatingBotGlassFrame(input: {
  readonly elements: ReadonlyArray<FloatingBotMeasuredElement>;
  readonly scrollClip: FloatingBotScrollClip | null;
  readonly openOpacity: number;
  readonly isDark: boolean;
}): FloatingBotGlassFrame {
  const openOpacity = Math.max(0, Math.min(1, input.openOpacity));
  if (openOpacity <= 0.005) {
    return { rects: [], interactiveRect: null, isDark: input.isDark };
  }

  // Prioritize fixed chrome (header, composer, pending cards) ahead of scrolling bubbles,
  // and keep bubbles newest-to-oldest so dense expanded threads never lose composer glass.
  const chromeRects: FloatingBotGlassRect[] = [];
  const bubbleRects: FloatingBotGlassRect[] = [];
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const el of input.elements) {
    if (el.width <= 0.5 || el.height <= 0.5) continue;
    let top = el.y;
    let bottom = el.y + el.height;
    let elementOpacity = el.opacity ?? 1;

    if (el.role === "bubble" && input.scrollClip !== null) {
      top = Math.max(top, input.scrollClip.top);
      bottom = Math.min(bottom, input.scrollClip.bottom);
      const visibleHeight = bottom - top;
      if (visibleHeight < 4) continue;
      if (input.scrollClip.fadeTopActive) {
        const distIntoFade = bottom - input.scrollClip.top;
        if (distIntoFade < FLOATING_BOT_FADE_TOP_PX) {
          elementOpacity *= Math.max(0, distIntoFade / FLOATING_BOT_FADE_TOP_PX);
        }
      }
    }

    const finalHeight = bottom - top;
    const finalOpacity = Math.max(0, Math.min(1, elementOpacity * openOpacity));
    if (finalHeight < 2 || finalOpacity <= 0.005) continue;

    const glassRect: FloatingBotGlassRect = {
      x: el.x,
      y: top,
      width: el.width,
      height: finalHeight,
      cornerRadius: el.cornerRadius,
      opacity: finalOpacity,
    };

    if (el.role === "bubble") {
      bubbleRects.push(glassRect);
    } else {
      chromeRects.push(glassRect);
    }

    // Exclude the top floating header pill from the lower interactive envelope so empty air
    // between the header pill and a short 1-2 bubble chat remains click-through to apps behind.
    if (el.role !== "header") {
      if (el.x < minX) minX = el.x;
      if (top < minY) minY = top;
      if (el.x + el.width > maxX) maxX = el.x + el.width;
      if (bottom > maxY) maxY = bottom;
    }
  }

  bubbleRects.reverse();
  const rects = [...chromeRects, ...bubbleRects].slice(0, MAX_FLOATING_BOT_GLASS_RECTS);

  const interactiveRect: FloatingBotInteractiveRect | null =
    Number.isFinite(minX) && maxX > minX && maxY > minY
      ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
      : null;

  return {
    rects,
    interactiveRect,
    isDark: input.isDark,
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
  if (keybindings.length === 0) return "Alt+`";
  const effective = effectiveShortcutsForCommand(keybindings, "bot.toggle");
  if (effective.length === 0) {
    // Explicit unbind (`when: "false"`) or shadowed rule unregisters the global shortcut;
    // older servers lacking any `bot.toggle` rule keep the default Alt+`.
    return keybindings.some((entry) => entry.command === "bot.toggle") ? null : "Alt+`";
  }
  return shortcutToElectronAccelerator(effective[0]!);
}
