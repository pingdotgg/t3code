import type {
  FloatingBotGlassFrame,
  FloatingBotGlassRect,
  FloatingBotInteractiveRect,
  FloatingBotNativeGlassKind,
} from "@t3tools/contracts";
import type * as Electron from "electron";

export const FLOATING_BOT_PANEL_WIDTH = 404;
export const FLOATING_BOT_COMPACT_PANEL_HEIGHT = 348;
export const FLOATING_BOT_EXPANDED_PANEL_HEIGHT = 584;
const FLOATING_BOT_MIN_PANEL_HEIGHT = 220;
const FLOATING_BOT_MAX_PANEL_HEIGHT = 760;
export const FLOATING_BOT_BOTTOM_MARGIN = 12;
export const DEFAULT_FLOATING_BOT_ACCELERATOR = "Alt+`";
const MAX_FLOATING_BOT_GLASS_RECTS = 40;

export type FloatingBotResizeAnchor = "top" | "bottom";

export interface FloatingBotResizedBounds {
  readonly bounds: FloatingBotRect;
  readonly anchor: FloatingBotResizeAnchor;
}

export interface FloatingBotNativeGlass {
  readonly kind: FloatingBotNativeGlassKind;
  readonly updateFrame: (frame: FloatingBotGlassFrame, contentHeight: number) => void;
  readonly isPrimaryMouseButtonDown: () => boolean | null;
  readonly dispose: () => void;
}

export interface FloatingBotPoint {
  readonly x: number;
  readonly y: number;
}

export interface FloatingBotRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function clampFloatingBotPanelHeight(height: number, workAreaHeight: number): number {
  const maxAllowed = Math.max(1, Math.min(FLOATING_BOT_MAX_PANEL_HEIGHT, workAreaHeight));
  const minAllowed = Math.min(FLOATING_BOT_MIN_PANEL_HEIGHT, maxAllowed);
  const safeHeight = Number.isFinite(height) ? height : FLOATING_BOT_COMPACT_PANEL_HEIGHT;
  return Math.round(Math.min(maxAllowed, Math.max(minAllowed, safeHeight)));
}

export function clampFloatingBotPosition(
  position: FloatingBotPoint,
  panelSize: { readonly width: number; readonly height: number },
  workArea: FloatingBotRect,
): FloatingBotPoint {
  const minX = workArea.x;
  const maxX = Math.max(minX, workArea.x + workArea.width - panelSize.width);
  const minY = workArea.y;
  const maxY = Math.max(minY, workArea.y + workArea.height - panelSize.height);
  return {
    x: Math.round(Math.min(Math.max(position.x, minX), maxX)),
    y: Math.round(Math.min(Math.max(position.y, minY), maxY)),
  };
}

export function computeFloatingBotPanelBounds(
  workArea: FloatingBotRect,
  rememberedOffset?: FloatingBotPoint,
  panelHeight = FLOATING_BOT_COMPACT_PANEL_HEIGHT,
): FloatingBotRect {
  const width = Math.min(FLOATING_BOT_PANEL_WIDTH, workArea.width);
  const height = clampFloatingBotPanelHeight(panelHeight, workArea.height);
  const defaultPosition = {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + workArea.height - height - FLOATING_BOT_BOTTOM_MARGIN,
  };
  const desired =
    rememberedOffset === undefined
      ? defaultPosition
      : { x: workArea.x + rememberedOffset.x, y: workArea.y + rememberedOffset.y };
  const clamped = clampFloatingBotPosition(desired, { width, height }, workArea);
  return { x: clamped.x, y: clamped.y, width, height };
}

/**
 * Resizes the tight-fit panel while anchoring symmetrically to available screen space:
 * growing expands upward from the composer when room exists, or downward when parked near
 * the macOS menu bar; shrinking reuses the remembered expansion anchor so expand→collapse
 * never ratchets upward on shorter displays.
 */
export function computeFloatingBotResizedBounds(
  currentBounds: FloatingBotRect,
  targetHeight: number,
  workArea: FloatingBotRect,
  preferredAnchor: FloatingBotResizeAnchor | null = null,
): FloatingBotResizedBounds {
  const width = Math.min(currentBounds.width, workArea.width);
  const height = clampFloatingBotPanelHeight(targetHeight, workArea.height);
  const delta = height - currentBounds.height;
  const workAreaBottom = workArea.y + workArea.height;
  const topGap = Math.max(0, currentBounds.y - workArea.y);
  const bottomGap = Math.max(0, workAreaBottom - (currentBounds.y + currentBounds.height));

  let desiredY = currentBounds.y;
  let anchor: FloatingBotResizeAnchor = preferredAnchor ?? (topGap <= bottomGap ? "top" : "bottom");

  if (delta > 0) {
    if (currentBounds.y - delta >= workArea.y) {
      desiredY = currentBounds.y - delta;
      anchor = "bottom";
    } else if (currentBounds.y + height <= workAreaBottom) {
      desiredY = currentBounds.y;
      anchor = "top";
    } else {
      anchor = topGap <= bottomGap ? "top" : "bottom";
      desiredY = anchor === "top" ? workArea.y : workAreaBottom - height;
    }
  } else if (delta < 0) {
    anchor = preferredAnchor ?? (topGap <= bottomGap ? "top" : "bottom");
    desiredY = anchor === "top" ? currentBounds.y : currentBounds.y - delta;
  }

  const clamped = clampFloatingBotPosition(
    { x: currentBounds.x, y: desiredY },
    { width, height },
    workArea,
  );
  return {
    bounds: { x: clamped.x, y: clamped.y, width, height },
    anchor,
  };
}

export function computeFloatingBotDraggedPosition(
  startCursor: FloatingBotPoint,
  currentCursor: FloatingBotPoint,
  startBounds: FloatingBotRect,
  activeWorkArea: FloatingBotRect,
  allWorkAreas: ReadonlyArray<FloatingBotRect> = [activeWorkArea],
): FloatingBotPoint {
  const workAreas = allWorkAreas.length > 0 ? allWorkAreas : [activeWorkArea];
  let minX = workAreas[0]!.x;
  let maxRight = workAreas[0]!.x + workAreas[0]!.width;
  for (const area of workAreas) {
    if (area.x < minX) minX = area.x;
    const right = area.x + area.width;
    if (right > maxRight) maxRight = right;
  }
  const maxX = Math.max(minX, maxRight - startBounds.width);
  const rawX = startBounds.x + (currentCursor.x - startCursor.x);
  const clampedX = Math.round(Math.min(Math.max(rawX, minX), maxX));

  const overlapping = workAreas.filter(
    (area) => area.x < clampedX + startBounds.width && area.x + area.width > clampedX,
  );
  const verticalAreas = overlapping.length > 0 ? overlapping : [activeWorkArea];
  let topMostY = verticalAreas[0]!.y;
  let bottomMostY = verticalAreas[0]!.y + verticalAreas[0]!.height;
  for (const area of verticalAreas) {
    if (area.y < topMostY) topMostY = area.y;
    const bottom = area.y + area.height;
    if (bottom > bottomMostY) bottomMostY = bottom;
  }
  const minY = topMostY;
  const maxY = Math.max(minY, bottomMostY - startBounds.height);
  const rawY = startBounds.y + (currentCursor.y - startCursor.y);
  return {
    x: clampedX,
    y: Math.round(Math.min(Math.max(rawY, minY), maxY)),
  };
}

function pointInsideRect(
  localX: number,
  localY: number,
  rect: FloatingBotInteractiveRect,
  padding: number,
): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    localX >= rect.x - padding &&
    localX <= rect.x + rect.width + padding &&
    localY >= rect.y - padding &&
    localY <= rect.y + rect.height + padding
  );
}

export function isPointInsideFloatingBotFrame(
  point: FloatingBotPoint,
  windowBounds: Pick<FloatingBotRect, "x" | "y">,
  frame: Pick<FloatingBotGlassFrame, "rects" | "interactiveRect">,
  padding: number,
): boolean {
  const localX = point.x - windowBounds.x;
  const localY = point.y - windowBounds.y;
  if (
    frame.interactiveRect !== null &&
    pointInsideRect(localX, localY, frame.interactiveRect, padding)
  ) {
    return true;
  }
  for (const rect of frame.rects) {
    if (rect.opacity > 0.01 && pointInsideRect(localX, localY, rect, padding)) {
      return true;
    }
  }
  return false;
}

export function toAppKitViewRect(
  frame: Pick<FloatingBotGlassRect, "x" | "y" | "width" | "height">,
  contentHeight: number,
  isFlipped: boolean,
): FloatingBotRect {
  const width = Math.max(0, frame.width);
  const height = Math.max(0, frame.height);
  return {
    x: frame.x,
    y: isFlipped ? frame.y : contentHeight - frame.y - height,
    width,
    height,
  };
}

function parseInteractiveRect(raw: unknown): FloatingBotInteractiveRect | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const { x, y, width, height } = value;
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    typeof height !== "number" ||
    !Number.isFinite(height)
  ) {
    return null;
  }
  return {
    x,
    y,
    width: Math.max(0, width),
    height: Math.max(0, height),
  };
}

function parseGlassRect(raw: unknown): FloatingBotGlassRect | null {
  const base = parseInteractiveRect(raw);
  if (base === null) return null;
  const value = raw as Record<string, unknown>;
  const { cornerRadius, opacity } = value;
  if (
    typeof cornerRadius !== "number" ||
    !Number.isFinite(cornerRadius) ||
    typeof opacity !== "number" ||
    !Number.isFinite(opacity)
  ) {
    return null;
  }
  return {
    ...base,
    cornerRadius: Math.max(0, cornerRadius),
    opacity: Math.min(1, Math.max(0, opacity)),
  };
}

export function parseFloatingBotGlassFrame(raw: unknown): FloatingBotGlassFrame | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (!Array.isArray(value.rects) || typeof value.isDark !== "boolean") return null;

  const rects: FloatingBotGlassRect[] = [];
  const limit = Math.min(value.rects.length, MAX_FLOATING_BOT_GLASS_RECTS);
  for (let index = 0; index < limit; index += 1) {
    const parsed = parseGlassRect(value.rects[index]);
    if (parsed === null) return null;
    rects.push(parsed);
  }

  let interactiveRect: FloatingBotInteractiveRect | null = null;
  if (value.interactiveRect !== null && value.interactiveRect !== undefined) {
    interactiveRect = parseInteractiveRect(value.interactiveRect);
    if (interactiveRect === null) return null;
  }

  return {
    rects,
    interactiveRect,
    isDark: value.isDark,
  };
}

interface CGRectValue {
  readonly origin: { readonly x: number; readonly y: number };
  readonly size: { readonly width: number; readonly height: number };
}

interface MacObjcRuntime {
  readonly objcGetClass: (name: string) => unknown;
  readonly sel: (name: string) => unknown;
  readonly msgSendPtr: (target: unknown, sel: unknown) => unknown;
  readonly msgSendPtr1: (target: unknown, sel: unknown, arg1: unknown) => unknown;
  readonly msgSendPtrCStr: (target: unknown, sel: unknown, arg1: string) => unknown;
  readonly msgSendPtrRect: (target: unknown, sel: unknown, rect: CGRectValue) => unknown;
  readonly msgSendBool: (target: unknown, sel: unknown) => boolean;
  readonly msgSendUInt64: (target: unknown, sel: unknown) => number | bigint;
  readonly msgSendVoid: (target: unknown, sel: unknown) => void;
  readonly msgSendVoidPtr: (target: unknown, sel: unknown, arg1: unknown) => void;
  readonly msgSendVoidBool: (target: unknown, sel: unknown, arg1: boolean) => void;
  readonly msgSendVoidDouble: (target: unknown, sel: unknown, arg1: number) => void;
  readonly msgSendVoidInt64: (target: unknown, sel: unknown, arg1: number) => void;
  readonly msgSendVoidUInt64: (target: unknown, sel: unknown, arg1: bigint) => void;
  readonly msgSendVoidRect: (target: unknown, sel: unknown, rect: CGRectValue) => void;
  readonly msgSendAddSubview: (
    target: unknown,
    sel: unknown,
    view: unknown,
    place: number,
    otherView: unknown,
  ) => void;
  readonly decodeViewPointer: (handle: Buffer) => unknown;
}

const NS_WINDOW_BELOW = -1;
const NS_WINDOW_COLLECTION_BEHAVIOR_FLOATING = 1n | 64n | 256n;
const NS_VISUAL_EFFECT_MATERIAL_HUD_WINDOW = 13;
const NS_VISUAL_EFFECT_BLENDING_BEHIND_WINDOW = 0;
const NS_VISUAL_EFFECT_STATE_ACTIVE = 1;
const NS_GLASS_EFFECT_VIEW_STYLE_REGULAR = 0;

let macObjcRuntimePromise: Promise<MacObjcRuntime | null> | undefined;

async function loadMacObjcRuntime(): Promise<MacObjcRuntime | null> {
  macObjcRuntimePromise ??= import("koffi")
    .then((mod) => {
      const koffi = mod.default ?? mod;
      const objc = koffi.load("/usr/lib/libobjc.A.dylib");
      koffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
      koffi.load("/System/Library/Frameworks/QuartzCore.framework/QuartzCore");

      const CGPoint = koffi.struct("T3FloatingBotCGPoint", { x: "double", y: "double" });
      const CGSize = koffi.struct("T3FloatingBotCGSize", { width: "double", height: "double" });
      koffi.struct("T3FloatingBotCGRect", { origin: CGPoint, size: CGSize });

      const objcGetClass = objc.func("void* objc_getClass(const char* name)");
      const selRegisterName = objc.func("void* sel_registerName(const char* name)");
      const selectorCache = new Map<string, unknown>();
      const sel = (name: string) => {
        let cached = selectorCache.get(name);
        if (cached === undefined) {
          cached = selRegisterName(name);
          selectorCache.set(name, cached);
        }
        return cached;
      };

      // Non-variadic typed bindings keep arm64 objc_msgSend register calling convention sound.
      return {
        objcGetClass,
        sel,
        msgSendPtr: objc.func("void* objc_msgSend(void* target, void* sel)"),
        msgSendPtr1: objc.func("void* objc_msgSend(void* target, void* sel, void* arg1)"),
        msgSendPtrCStr: objc.func("void* objc_msgSend(void* target, void* sel, const char* arg1)"),
        msgSendPtrRect: objc.func(
          "void* objc_msgSend(void* target, void* sel, T3FloatingBotCGRect rect)",
        ),
        msgSendBool: objc.func("bool objc_msgSend(void* target, void* sel)"),
        msgSendUInt64: objc.func("uint64_t objc_msgSend(void* target, void* sel)"),
        msgSendVoid: objc.func("void objc_msgSend(void* target, void* sel)"),
        msgSendVoidPtr: objc.func("void objc_msgSend(void* target, void* sel, void* arg1)"),
        msgSendVoidBool: objc.func("void objc_msgSend(void* target, void* sel, bool arg1)"),
        msgSendVoidDouble: objc.func("void objc_msgSend(void* target, void* sel, double arg1)"),
        msgSendVoidInt64: objc.func("void objc_msgSend(void* target, void* sel, int64_t arg1)"),
        msgSendVoidUInt64: objc.func("void objc_msgSend(void* target, void* sel, uint64_t arg1)"),
        msgSendVoidRect: objc.func(
          "void objc_msgSend(void* target, void* sel, T3FloatingBotCGRect rect)",
        ),
        msgSendAddSubview: objc.func(
          "void objc_msgSend(void* target, void* sel, void* view, int64_t place, void* otherView)",
        ),
        decodeViewPointer: (handle: Buffer) => koffi.decode(handle, "void*"),
      } satisfies MacObjcRuntime;
    })
    .catch(() => null);
  return macObjcRuntimePromise;
}

function makeNoopGlass(kind: FloatingBotNativeGlassKind): FloatingBotNativeGlass {
  return {
    kind,
    updateFrame: () => {},
    isPrimaryMouseButtonDown: () => null,
    dispose: () => {},
  };
}

export async function attachFloatingBotNativeGlass(
  window: Electron.BrowserWindow,
  platform: NodeJS.Platform,
): Promise<FloatingBotNativeGlass> {
  if (platform === "win32") return makeNoopGlass("acrylic");
  if (platform !== "darwin") return makeNoopGlass("none");

  const rt = await loadMacObjcRuntime();
  if (rt === null || window.isDestroyed()) return makeNoopGlass("none");

  try {
    const contentView = rt.decodeViewPointer(window.getNativeWindowHandle());
    if (!contentView) return makeNoopGlass("none");

    const nsWindow = rt.msgSendPtr(contentView, rt.sel("window"));
    if (!nsWindow) return makeNoopGlass("none");

    const nsColorClass = rt.objcGetClass("NSColor");
    const nsStringClass = rt.objcGetClass("NSString");
    const nsAppearanceClass = rt.objcGetClass("NSAppearance");
    const nsEventClass = rt.objcGetClass("NSEvent");
    const caTransactionClass = rt.objcGetClass("CATransaction");
    const glassClass = rt.objcGetClass("NSGlassEffectView");
    const visualClass = rt.objcGetClass("NSVisualEffectView");

    // Electron's `type: "panel"` already sets NSWindowStyleMaskNonactivatingPanel; mutating
    // styleMask after creation trips Electron's NativeWidgetNSWindowBridge check.
    rt.msgSendVoidBool(nsWindow, rt.sel("setHidesOnDeactivate:"), false);
    rt.msgSendVoidBool(nsWindow, rt.sel("setOpaque:"), false);
    rt.msgSendVoidBool(nsWindow, rt.sel("setHasShadow:"), false);
    rt.msgSendVoidUInt64(
      nsWindow,
      rt.sel("setCollectionBehavior:"),
      NS_WINDOW_COLLECTION_BEHAVIOR_FLOATING,
    );
    if (nsColorClass) {
      const clearColor = rt.msgSendPtr(nsColorClass, rt.sel("clearColor"));
      if (clearColor) rt.msgSendVoidPtr(nsWindow, rt.sel("setBackgroundColor:"), clearColor);
    }

    const viewClass = glassClass ?? visualClass;
    if (!viewClass) return makeNoopGlass("none");
    const kind: FloatingBotNativeGlassKind = glassClass ? "liquid" : "vibrancy";

    const zeroRect: CGRectValue = { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } };
    const isFlipped = rt.msgSendBool(contentView, rt.sel("isFlipped"));

    const resolveAppearance = (isDark: boolean): unknown => {
      if (!nsAppearanceClass || !nsStringClass) return null;
      const name = rt.msgSendPtrCStr(
        nsStringClass,
        rt.sel("stringWithUTF8String:"),
        isDark ? "NSAppearanceNameDarkAqua" : "NSAppearanceNameAqua",
      );
      if (!name) return null;
      return rt.msgSendPtr1(nsAppearanceClass, rt.sel("appearanceNamed:"), name);
    };

    const createGlassView = (appearance: unknown): unknown => {
      const allocated = rt.msgSendPtr(viewClass, rt.sel("alloc"));
      const glassView = rt.msgSendPtrRect(allocated, rt.sel("initWithFrame:"), zeroRect);
      if (!glassView) return null;

      rt.msgSendVoidBool(glassView, rt.sel("setWantsLayer:"), true);
      rt.msgSendVoidUInt64(glassView, rt.sel("setAutoresizingMask:"), 0n);
      rt.msgSendVoidDouble(glassView, rt.sel("setAlphaValue:"), 0);
      rt.msgSendVoidBool(glassView, rt.sel("setHidden:"), true);

      if (kind === "liquid") {
        rt.msgSendVoidInt64(glassView, rt.sel("setStyle:"), NS_GLASS_EFFECT_VIEW_STYLE_REGULAR);
        rt.msgSendVoidDouble(glassView, rt.sel("setCornerRadius:"), 16);
      } else {
        rt.msgSendVoidInt64(
          glassView,
          rt.sel("setMaterial:"),
          NS_VISUAL_EFFECT_MATERIAL_HUD_WINDOW,
        );
        rt.msgSendVoidInt64(
          glassView,
          rt.sel("setBlendingMode:"),
          NS_VISUAL_EFFECT_BLENDING_BEHIND_WINDOW,
        );
        rt.msgSendVoidInt64(glassView, rt.sel("setState:"), NS_VISUAL_EFFECT_STATE_ACTIVE);
        const layer = rt.msgSendPtr(glassView, rt.sel("layer"));
        if (layer) {
          rt.msgSendVoidBool(layer, rt.sel("setMasksToBounds:"), true);
          rt.msgSendVoidDouble(layer, rt.sel("setCornerRadius:"), 16);
        }
      }

      if (appearance) {
        rt.msgSendVoidPtr(glassView, rt.sel("setAppearance:"), appearance);
      }

      rt.msgSendAddSubview(
        contentView,
        rt.sel("addSubview:positioned:relativeTo:"),
        glassView,
        NS_WINDOW_BELOW,
        null,
      );
      return glassView;
    };

    const initialView = createGlassView(null);
    if (!initialView) return makeNoopGlass("none");
    const glassPool: unknown[] = [initialView];

    let lastIsDark: boolean | null = null;
    let disposed = false;

    return {
      kind,
      updateFrame: (frame, contentHeight) => {
        if (disposed || window.isDestroyed()) return;
        const appearanceChanged = frame.isDark !== lastIsDark;
        const needed = Math.min(frame.rects.length, MAX_FLOATING_BOT_GLASS_RECTS);
        // Resolve autoreleased NSAppearance fresh within the current runloop turn rather than caching raw pointers.
        const appearance =
          appearanceChanged || glassPool.length < needed ? resolveAppearance(frame.isDark) : null;
        if (appearanceChanged) {
          lastIsDark = frame.isDark;
        }

        while (glassPool.length < needed) {
          const created = createGlassView(appearance);
          if (!created) break;
          glassPool.push(created);
        }

        if (caTransactionClass) {
          rt.msgSendVoid(caTransactionClass, rt.sel("begin"));
          rt.msgSendVoidBool(caTransactionClass, rt.sel("setDisableActions:"), true);
        }

        try {
          for (let index = 0; index < glassPool.length; index += 1) {
            const view = glassPool[index]!;
            if (appearanceChanged && appearance) {
              rt.msgSendVoidPtr(view, rt.sel("setAppearance:"), appearance);
            }
            const rectInput = index < needed ? frame.rects[index] : undefined;
            if (
              rectInput === undefined ||
              rectInput.width <= 0.5 ||
              rectInput.height <= 0.5 ||
              rectInput.opacity <= 0.005
            ) {
              rt.msgSendVoidDouble(view, rt.sel("setAlphaValue:"), 0);
              rt.msgSendVoidBool(view, rt.sel("setHidden:"), true);
              continue;
            }

            const rect = toAppKitViewRect(rectInput, contentHeight, isFlipped);
            const safeRadius = Math.min(rectInput.cornerRadius, rect.width / 2, rect.height / 2);
            rt.msgSendVoidBool(view, rt.sel("setHidden:"), false);
            rt.msgSendVoidRect(view, rt.sel("setFrame:"), {
              origin: { x: rect.x, y: rect.y },
              size: { width: rect.width, height: rect.height },
            });
            rt.msgSendVoidDouble(view, rt.sel("setAlphaValue:"), rectInput.opacity);
            if (kind === "liquid") {
              rt.msgSendVoidDouble(view, rt.sel("setCornerRadius:"), safeRadius);
            } else {
              const layer = rt.msgSendPtr(view, rt.sel("layer"));
              if (layer) {
                rt.msgSendVoidBool(layer, rt.sel("setMasksToBounds:"), true);
                rt.msgSendVoidDouble(layer, rt.sel("setCornerRadius:"), safeRadius);
              }
            }
          }
        } finally {
          if (caTransactionClass) {
            rt.msgSendVoid(caTransactionClass, rt.sel("commit"));
          }
        }
      },
      isPrimaryMouseButtonDown: () => {
        if (disposed || !nsEventClass) return null;
        try {
          const pressed = rt.msgSendUInt64(nsEventClass, rt.sel("pressedMouseButtons"));
          return (BigInt(pressed) & 1n) !== 0n;
        } catch {
          return null;
        }
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        for (const view of glassPool) {
          try {
            rt.msgSendVoid(view, rt.sel("removeFromSuperview"));
            rt.msgSendVoid(view, rt.sel("release"));
          } catch {
            // Window teardown may already have released native views.
          }
        }
        glassPool.length = 0;
      },
    };
  } catch {
    return makeNoopGlass("none");
  }
}
