import type { FloatingBotGlassFrame, FloatingBotNativeGlassKind } from "@t3tools/contracts";
import type * as Electron from "electron";

export const FLOATING_BOT_PANEL_WIDTH = 496;
export const FLOATING_BOT_PANEL_HEIGHT = 640;
export const FLOATING_BOT_BOTTOM_MARGIN = 12;
export const DEFAULT_FLOATING_BOT_ACCELERATOR = "Alt+`";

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
): FloatingBotRect {
  const width = Math.min(FLOATING_BOT_PANEL_WIDTH, workArea.width);
  const height = Math.min(FLOATING_BOT_PANEL_HEIGHT, workArea.height);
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

export function computeFloatingBotDraggedPosition(
  startCursor: FloatingBotPoint,
  currentCursor: FloatingBotPoint,
  startBounds: FloatingBotRect,
  activeWorkArea: FloatingBotRect,
  allWorkAreas: ReadonlyArray<FloatingBotRect> = [activeWorkArea],
  visibleTopInset = 0,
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
  const clampedInset = Math.max(0, Math.min(startBounds.height - 64, visibleTopInset));
  const minY = topMostY - clampedInset;
  const maxY = Math.max(minY, bottomMostY - startBounds.height);
  const rawY = startBounds.y + (currentCursor.y - startCursor.y);
  return {
    x: clampedX,
    y: Math.round(Math.min(Math.max(rawY, minY), maxY)),
  };
}

export function isPointInsideFloatingBotFrame(
  point: FloatingBotPoint,
  windowBounds: Pick<FloatingBotRect, "x" | "y">,
  frame: Pick<FloatingBotGlassFrame, "x" | "y" | "width" | "height">,
  padding: number,
): boolean {
  const localX = point.x - windowBounds.x;
  const localY = point.y - windowBounds.y;
  return (
    localX >= frame.x - padding &&
    localX <= frame.x + frame.width + padding &&
    localY >= frame.y - padding &&
    localY <= frame.y + frame.height + padding
  );
}

export function toAppKitViewRect(
  frame: Pick<FloatingBotGlassFrame, "x" | "y" | "width" | "height">,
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

export function parseFloatingBotGlassFrame(raw: unknown): FloatingBotGlassFrame | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const x = value.x;
  const y = value.y;
  const width = value.width;
  const height = value.height;
  const cornerRadius = value.cornerRadius;
  const opacity = value.opacity;
  const isDark = value.isDark;
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    typeof cornerRadius !== "number" ||
    !Number.isFinite(cornerRadius) ||
    typeof opacity !== "number" ||
    !Number.isFinite(opacity) ||
    typeof isDark !== "boolean"
  ) {
    return null;
  }
  return {
    x,
    y,
    width: Math.max(0, width),
    height: Math.max(0, height),
    cornerRadius: Math.max(0, cornerRadius),
    opacity: Math.min(1, Math.max(0, opacity)),
    isDark,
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
    const allocated = rt.msgSendPtr(viewClass, rt.sel("alloc"));
    const glassView = rt.msgSendPtrRect(allocated, rt.sel("initWithFrame:"), zeroRect);
    if (!glassView) return makeNoopGlass("none");

    rt.msgSendVoidBool(glassView, rt.sel("setWantsLayer:"), true);
    rt.msgSendVoidUInt64(glassView, rt.sel("setAutoresizingMask:"), 0n);
    rt.msgSendVoidDouble(glassView, rt.sel("setAlphaValue:"), 0);

    if (kind === "liquid") {
      rt.msgSendVoidInt64(glassView, rt.sel("setStyle:"), NS_GLASS_EFFECT_VIEW_STYLE_REGULAR);
      rt.msgSendVoidDouble(glassView, rt.sel("setCornerRadius:"), 24);
    } else {
      rt.msgSendVoidInt64(glassView, rt.sel("setMaterial:"), NS_VISUAL_EFFECT_MATERIAL_HUD_WINDOW);
      rt.msgSendVoidInt64(
        glassView,
        rt.sel("setBlendingMode:"),
        NS_VISUAL_EFFECT_BLENDING_BEHIND_WINDOW,
      );
      rt.msgSendVoidInt64(glassView, rt.sel("setState:"), NS_VISUAL_EFFECT_STATE_ACTIVE);
      const layer = rt.msgSendPtr(glassView, rt.sel("layer"));
      if (layer) {
        rt.msgSendVoidBool(layer, rt.sel("setMasksToBounds:"), true);
        rt.msgSendVoidDouble(layer, rt.sel("setCornerRadius:"), 24);
      }
    }

    rt.msgSendAddSubview(
      contentView,
      rt.sel("addSubview:positioned:relativeTo:"),
      glassView,
      NS_WINDOW_BELOW,
      null,
    );

    const isFlipped = rt.msgSendBool(contentView, rt.sel("isFlipped"));
    const applyAppearance = (isDark: boolean) => {
      if (!nsAppearanceClass || !nsStringClass) return;
      const name = rt.msgSendPtrCStr(
        nsStringClass,
        rt.sel("stringWithUTF8String:"),
        isDark ? "NSAppearanceNameDarkAqua" : "NSAppearanceNameAqua",
      );
      if (!name) return;
      const appearance = rt.msgSendPtr1(nsAppearanceClass, rt.sel("appearanceNamed:"), name);
      if (appearance) rt.msgSendVoidPtr(glassView, rt.sel("setAppearance:"), appearance);
    };

    let lastIsDark: boolean | null = null;
    let disposed = false;

    return {
      kind,
      updateFrame: (frame, contentHeight) => {
        if (disposed || window.isDestroyed()) return;
        const rect = toAppKitViewRect(frame, contentHeight, isFlipped);
        if (caTransactionClass) {
          rt.msgSendVoid(caTransactionClass, rt.sel("begin"));
          rt.msgSendVoidBool(caTransactionClass, rt.sel("setDisableActions:"), true);
        }
        rt.msgSendVoidRect(glassView, rt.sel("setFrame:"), {
          origin: { x: rect.x, y: rect.y },
          size: { width: rect.width, height: rect.height },
        });
        rt.msgSendVoidDouble(glassView, rt.sel("setAlphaValue:"), frame.opacity);
        if (kind === "liquid") {
          rt.msgSendVoidDouble(glassView, rt.sel("setCornerRadius:"), frame.cornerRadius);
        } else {
          const layer = rt.msgSendPtr(glassView, rt.sel("layer"));
          if (layer) rt.msgSendVoidDouble(layer, rt.sel("setCornerRadius:"), frame.cornerRadius);
        }
        if (frame.isDark !== lastIsDark) {
          lastIsDark = frame.isDark;
          applyAppearance(frame.isDark);
        }
        if (caTransactionClass) {
          rt.msgSendVoid(caTransactionClass, rt.sel("commit"));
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
        try {
          rt.msgSendVoid(glassView, rt.sel("removeFromSuperview"));
          rt.msgSendVoid(glassView, rt.sel("release"));
        } catch {
          // Window teardown may already have released native views.
        }
      },
    };
  } catch {
    return makeNoopGlass("none");
  }
}
