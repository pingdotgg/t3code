import type {
  FloatingBotContentSize,
  FloatingBotFeedMask,
  FloatingBotGlassFrame,
  FloatingBotGlassRect,
  FloatingBotInteractiveRect,
  KeybindingShortcut,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";

import { isMacPlatform } from "@t3tools/shared/keybindings";

import { effectiveShortcutsForCommand } from "../keybindings";
import { surfaceShortcutKey } from "./surfaceShortcutKey";

const FLOATING_BOT_EXPANDED_CONTENT_HEIGHT = 572;
const FLOATING_BOT_EXPANDED_EXTRA_HEIGHT = 236;

/** Minimum content width at which chat and the work sidebar sit side by side. */
export const FLOATING_BOT_WIDE_CONTENT_WIDTH = 640;
const FLOATING_BOT_SIDEBAR_EXTRA_WIDTH = 340;
export const FLOATING_BOT_SIDEBAR_MIN_OPEN_WIDTH = 720;
export const FLOATING_BOT_SIDEBAR_MIN_OPEN_HEIGHT = 480;
const FLOATING_BOT_SIDEBAR_MIN_WIDTH = 280;
const FLOATING_BOT_SIDEBAR_MAX_WIDTH = 340;
const FLOATING_BOT_SIDEBAR_WIDTH_RATIO = 0.46;

export interface FloatingBotWorkSizingOptions {
  readonly workAutoWidened?: boolean;
  readonly workAutoHeightened?: boolean;
}

/** Expanding grows the size the user chose by a fixed step, up to at least the preset size. */
export function floatingBotTargetContentSize(
  size: FloatingBotContentSize,
  expanded: boolean,
  options?: FloatingBotWorkSizingOptions,
): FloatingBotContentSize {
  const expandedHeight = expanded
    ? Math.max(
        FLOATING_BOT_EXPANDED_CONTENT_HEIGHT,
        size.height + FLOATING_BOT_EXPANDED_EXTRA_HEIGHT,
      )
    : size.height;
  const height = options?.workAutoHeightened
    ? Math.max(expandedHeight, FLOATING_BOT_SIDEBAR_MIN_OPEN_HEIGHT)
    : expandedHeight;
  const width =
    options?.workAutoWidened && size.width < FLOATING_BOT_WIDE_CONTENT_WIDTH
      ? Math.max(FLOATING_BOT_SIDEBAR_MIN_OPEN_WIDTH, size.width + FLOATING_BOT_SIDEBAR_EXTRA_WIDTH)
      : size.width;
  return { width, height };
}

export interface FloatingBotWorkLayout {
  readonly mode: "wide" | "narrow";
  readonly sidebarVisible: boolean;
  readonly narrowOverlay: boolean;
  readonly sidebarWidth: number;
}

/** Resolves whether the floating bot renders chat + work sidebar side by side or as a toggled panel. */
export function resolveFloatingBotWorkLayout(
  contentWidth: number,
  workOpen: boolean,
): FloatingBotWorkLayout {
  const wide = contentWidth >= FLOATING_BOT_WIDE_CONTENT_WIDTH;
  const sidebarWidth = wide
    ? Math.min(
        FLOATING_BOT_SIDEBAR_MAX_WIDTH,
        Math.max(
          FLOATING_BOT_SIDEBAR_MIN_WIDTH,
          Math.round(contentWidth * FLOATING_BOT_SIDEBAR_WIDTH_RATIO),
        ),
      )
    : Math.max(0, Math.round(contentWidth));
  return {
    mode: wide ? "wide" : "narrow",
    sidebarVisible: workOpen,
    narrowOverlay: workOpen && !wide,
    sidebarWidth,
  };
}

/**
 * The feed fades out over `top`/`bottom` px inside its edges once content scrolls past them. At
 * rest nothing crosses an edge, so the fade sits outside it instead (`bleed`), where it only
 * softens the shadows of the nearest bubbles rather than cutting them at the edge.
 */
const FLOATING_BOT_FEED_FADE = { top: 28, bottom: 16, bleedTop: 14, bleedBottom: 22 } as const;
/**
 * How far a bubble's glass reaches past the mask's outer stops, where the mask hides it. More than
 * a corner radius, so the cut and its corners never show. Left uncut, a tall bubble's glass runs up
 * off the window.
 */
const FLOATING_BOT_FEED_GLASS_OVERHANG = 24;

export interface FloatingBotFeedFade {
  readonly top: number;
  readonly bottom: number;
}

export const NO_FLOATING_BOT_FEED_FADE: FloatingBotFeedFade = { top: 0, bottom: 0 };

export function computeFloatingBotFeedFade(input: {
  readonly scrollTop: number;
  readonly distanceFromBottom: number;
}): FloatingBotFeedFade {
  return {
    top: Math.min(FLOATING_BOT_FEED_FADE.top, Math.max(0, input.scrollTop)),
    bottom: Math.min(FLOATING_BOT_FEED_FADE.bottom, Math.max(0, input.distanceFromBottom)),
  };
}

function computeFloatingBotFeedMask(
  viewportTop: number,
  viewportBottom: number,
  fade: FloatingBotFeedFade,
): FloatingBotFeedMask {
  // The two fades share at most half of a short feed, so its middle stays fully visible.
  const room = Math.max(0, viewportBottom - viewportTop) / 2;
  const reach = fade.top + fade.bottom;
  const scale = reach > room ? room / reach : 1;
  return {
    fadeInStart:
      viewportTop - FLOATING_BOT_FEED_FADE.bleedTop * (1 - fade.top / FLOATING_BOT_FEED_FADE.top),
    fadeInEnd: viewportTop + fade.top * scale,
    fadeOutStart: viewportBottom - fade.bottom * scale,
    fadeOutEnd:
      viewportBottom +
      FLOATING_BOT_FEED_FADE.bleedBottom * (1 - fade.bottom / FLOATING_BOT_FEED_FADE.bottom),
  };
}

/** The same fade as CSS custom properties for `.floating-bot-feed`, relative to its own edges. */
export function floatingBotFeedMaskProperties(
  fade: FloatingBotFeedFade,
  viewportHeight: number,
): ReadonlyArray<readonly [name: string, value: string]> {
  const mask = computeFloatingBotFeedMask(0, viewportHeight, fade);
  return [
    ["--floating-bot-fade-in-start", `${mask.fadeInStart.toFixed(2)}px`],
    ["--floating-bot-fade-in-end", `${mask.fadeInEnd.toFixed(2)}px`],
    ["--floating-bot-fade-out-start", `${(mask.fadeOutStart - viewportHeight).toFixed(2)}px`],
    ["--floating-bot-fade-out-end", `${(mask.fadeOutEnd - viewportHeight).toFixed(2)}px`],
  ];
}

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

export interface FloatingBotStashVisuals {
  readonly panelScale: number;
  readonly panelOpacity: number;
  readonly buttonScale: number;
  readonly buttonOpacity: number;
}

const STASH_PANEL_END_SCALE = 0.1;

/**
 * A thrown panel shrinks into its stash button's spot while the button grows out of it: 0 is the
 * whole panel, 1 the button alone. The way back runs the same path in reverse.
 */
export function computeFloatingBotStashVisuals(stash: number): FloatingBotStashVisuals {
  const progress = Math.max(0, Math.min(1, stash));
  const buttonIn = Math.max(0, (progress - 0.35) / 0.65);
  return {
    panelScale: 1 - (1 - STASH_PANEL_END_SCALE) * progress,
    panelOpacity: Math.max(0, 1 - progress / 0.7),
    buttonScale: 0.6 + 0.4 * buttonIn,
    buttonOpacity: buttonIn,
  };
}

/**
 * A press that brings the panel into focus fires the window's focus event about 1 ms before its
 * pointerdown, so that press reads the panel as focused already.
 */
const FLOATING_BOT_FOCUSING_PRESS_MS = 200;

/** What lies under a press: the box's air, an island of the feed, or anything else. */
export type FloatingBotPressTarget = "air" | "message" | "other";

export interface FloatingBotPanelFocus {
  readonly focused: boolean;
  readonly msSinceFocus: number;
  readonly pressedSinceFocus: boolean;
}

/** Conversation history opacity while the desktop floating bot is blurred and idle. */
export const FLOATING_BOT_INACTIVE_HISTORY_OPACITY = 0.35;

export interface FloatingBotHistoryActivity {
  readonly desktopPanel: boolean;
  readonly open: boolean;
  readonly windowFocused: boolean;
  readonly pointerInside: boolean;
  readonly pointerActive: boolean;
  readonly popupOpen: boolean;
}

export function isFloatingBotHistoryInactive(activity: FloatingBotHistoryActivity): boolean {
  if (!activity.desktopPanel || !activity.open) return false;
  return (
    !activity.windowFocused &&
    !activity.pointerInside &&
    !activity.pointerActive &&
    !activity.popupOpen
  );
}

export function resolveFloatingBotHistoryOpacity(activity: FloatingBotHistoryActivity): number {
  return isFloatingBotHistoryInactive(activity) ? FLOATING_BOT_INACTIVE_HISTORY_OPACITY : 1;
}

/**
 * Whether a press moves the panel, which is also where the pointer shows a hand. The air always
 * does. A message does only while the panel is out of focus and for the press that brings it into
 * focus, so selecting text takes one click first.
 */
export function floatingBotPressMovesPanel(
  target: FloatingBotPressTarget,
  focus: FloatingBotPanelFocus,
): boolean {
  if (target !== "message") return target === "air";
  return (
    !focus.focused ||
    (!focus.pressedSinceFocus && focus.msSinceFocus < FLOATING_BOT_FOCUSING_PRESS_MS)
  );
}

export interface FloatingBotMeasuredElement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly cornerRadius: number;
  readonly opacity?: number;
  readonly role: "bubble" | "pending" | "composer" | "panel";
}

export interface FloatingBotFeedClip {
  readonly top: number;
  readonly bottom: number;
  readonly fade: FloatingBotFeedFade;
}

const MAX_FLOATING_BOT_GLASS_RECTS = 40;

export function emptyFloatingBotGlassFrame(isDark: boolean): FloatingBotGlassFrame {
  return {
    rects: [],
    feedRects: [],
    feedMask: null,
    interactiveRect: null,
    backdrop: null,
    fitHeight: null,
    composerOnlyHeight: null,
    composerOnly: false,
    isDark,
  };
}

/** Growths with nothing under way closer together than this move the window's top edge once. */
export const FLOATING_BOT_FIT_GROW_INTERVAL_MS = 250;
/** How long the conversation keeps its height, with nothing under way, before the window shrinks. */
export const FLOATING_BOT_FIT_SETTLE_MS = 500;

export interface FloatingBotFit {
  /** How much of the box's height the window shows, or null for the whole box. */
  readonly height: number | null;
  /** The height the conversation needs, or null while the panel needs its whole box. */
  readonly contentHeight: number | null;
  readonly active: boolean;
  /** When the conversation last changed its height, or something under way ended. */
  readonly changedAt: number;
  readonly movedAt: number;
}

export interface FloatingBotFitInput {
  readonly contentHeight: number | null;
  /** A run, a send or a draft is under way, which grows the conversation again soon. */
  readonly active: boolean;
  /** Older history is loading in: the window keeps its height until it is in. */
  readonly loadingHistory: boolean;
  /** An edge drag is under way: the window waits until release instead of stepping mid-drag. */
  readonly resizing?: boolean;
  /** Grow at once to `contentHeight` without waiting or taking the whole box (composer-only). */
  readonly immediateGrow?: boolean;
  readonly now: number;
}

/**
 * Each move of the window's top edge hides the panel for a few frames. A conversation that outgrows
 * the window while something is under way takes the whole box at once, so a run moves the edge
 * twice at most; otherwise the window follows at most every `FLOATING_BOT_FIT_GROW_INTERVAL_MS`.
 */
export function nextFloatingBotFit(
  previous: FloatingBotFit | null,
  input: FloatingBotFitInput,
): FloatingBotFit {
  const { contentHeight, active, now } = input;
  if (contentHeight === null) {
    const movedAt = previous?.height === null ? previous.movedAt : now;
    return { height: null, contentHeight, active, changedAt: now, movedAt };
  }
  if (previous === null) {
    return { height: contentHeight, contentHeight, active, changedAt: now, movedAt: now };
  }
  // What ended often leaves the conversation's height a frame later, so its end counts as a change.
  const changedAt =
    contentHeight === previous.contentHeight && (active || !previous.active)
      ? previous.changedAt
      : now;
  const shown = previous.height;
  let height = shown;
  if (input.loadingHistory || input.resizing === true || contentHeight === shown) {
    height = shown;
  } else if (shown !== null && contentHeight > shown) {
    if (input.immediateGrow) height = contentHeight;
    else if (active) height = null;
    else if (now - previous.movedAt >= FLOATING_BOT_FIT_GROW_INTERVAL_MS) height = contentHeight;
  } else if (!active && now - changedAt >= FLOATING_BOT_FIT_SETTLE_MS) {
    height = contentHeight;
  }
  const movedAt = height === shown ? previous.movedAt : now;
  return { height, contentHeight, active, changedAt, movedAt };
}

/** In how many ms the window would follow the conversation, or null when nothing waits. */
export function floatingBotFitWaitMs(
  fit: FloatingBotFit,
  input: FloatingBotFitInput,
): number | null {
  const { contentHeight, height } = fit;
  if (
    contentHeight === null ||
    contentHeight === height ||
    input.loadingHistory ||
    input.resizing === true
  ) {
    return null;
  }
  if (input.active) return null;
  if (height !== null && contentHeight > height) {
    return Math.max(0, fit.movedAt + FLOATING_BOT_FIT_GROW_INTERVAL_MS - input.now);
  }
  return Math.max(0, fit.changedAt + FLOATING_BOT_FIT_SETTLE_MS - input.now);
}

export function buildFloatingBotGlassFrame(input: {
  readonly elements: ReadonlyArray<FloatingBotMeasuredElement>;
  readonly feedClip: FloatingBotFeedClip | null;
  /** The islands' box. The panel takes the mouse inside it, air included, and nowhere else. */
  readonly box: FloatingBotInteractiveRect | null;
  /** The box's outline while the pointer is in the box, or null. */
  readonly backdrop: FloatingBotGlassFrame["backdrop"];
  readonly fitHeight: number | null;
  readonly composerOnlyHeight?: number | null;
  readonly composerOnly?: boolean;
  readonly openOpacity: number;
  readonly isDark: boolean;
}): FloatingBotGlassFrame {
  const openOpacity = Math.max(0, Math.min(1, input.openOpacity));
  if (openOpacity <= 0.005) return emptyFloatingBotGlassFrame(input.isDark);

  const feedClip = input.feedClip;
  const feedMask =
    feedClip === null
      ? null
      : computeFloatingBotFeedMask(feedClip.top, feedClip.bottom, feedClip.fade);

  // Fixed chrome (the dock, pending cards) always gets glass; bubbles follow newest
  // first, so a dense thread loses glass on its oldest visible bubbles and never on the composer.
  const rects: FloatingBotGlassRect[] = [];
  const feedRects: FloatingBotGlassRect[] = [];

  for (const el of input.elements) {
    if (el.width <= 0.5 || el.height <= 0.5) continue;
    const opacity = Math.max(0, Math.min(1, (el.opacity ?? 1) * openOpacity));
    if (opacity <= 0.005) continue;

    const inFeed = el.role === "bubble" && feedMask !== null;
    let glassTop = el.y;
    let glassBottom = el.y + el.height;
    if (inFeed) {
      glassTop = Math.max(glassTop, feedMask.fadeInStart - FLOATING_BOT_FEED_GLASS_OVERHANG);
      glassBottom = Math.min(glassBottom, feedMask.fadeOutEnd + FLOATING_BOT_FEED_GLASS_OVERHANG);
      if (glassBottom - glassTop <= 0.5) continue;
    }

    (inFeed ? feedRects : rects).push({
      x: el.x,
      y: glassTop,
      width: el.width,
      height: glassBottom - glassTop,
      cornerRadius: el.cornerRadius,
      opacity,
    });
  }

  feedRects.reverse();

  return {
    rects: rects.slice(0, MAX_FLOATING_BOT_GLASS_RECTS),
    feedRects: feedRects.slice(0, Math.max(0, MAX_FLOATING_BOT_GLASS_RECTS - rects.length)),
    feedMask,
    interactiveRect: input.box,
    backdrop: input.backdrop,
    fitHeight: input.fitHeight,
    composerOnlyHeight: input.composerOnlyHeight ?? null,
    composerOnly: input.composerOnly ?? false,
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

type FloatingBotCloseShortcutEvent = Pick<
  KeyboardEvent,
  "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
> &
  Partial<Pick<KeyboardEvent, "code" | "getModifierState">>;

export function isFloatingBotCloseShortcut(
  event: FloatingBotCloseShortcutEvent,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  const isMac = isMacPlatform(platform);
  const hasModifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!hasModifier || event.altKey || event.shiftKey) return false;
  if (event.getModifierState?.("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) return false;
  if (event.key === "Process") return event.code === "KeyW";
  return surfaceShortcutKey(event) === "w";
}
