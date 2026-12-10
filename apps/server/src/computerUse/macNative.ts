// @effect-diagnostics nodeBuiltinImport:off -- Loaded only by the isolated native worker.
/**
 * Direct macOS calls xa11y lacks: per-process events, window list, menu bar, hit test.
 * Posted pointer events reach a background window only with its number (fields 51, 91, 92), the
 * poster (41, checked by Chromium) and SkyLight's window-relative location; the pointer stays put.
 * CF refs cross ffi-rs as BigInt (tagged pointers overflow JS numbers); one request per worker, no release.
 */
import * as NodeModule from "node:module";
import * as NodeProcess from "node:process";
import * as NodeTimersPromises from "node:timers/promises";

type Ffi = typeof import("ffi-rs");
// A single-executable server resolves packages on disk only through `require`.
const requireNative = NodeModule.createRequire(import.meta.url);
type FfiParams = Parameters<Ffi["load"]>[0];
type Rect = { x: number; y: number; width: number; height: number };

type NativeWindow = {
  readonly id: number;
  readonly pid: number;
  readonly layer: number;
  readonly bounds: Rect;
};
/** The window server's front app: its pid, and its process serial number to bring it back. */
export type FrontProcess = { readonly pid: number; readonly psn: bigint };
export type MenuItem = {
  readonly title: string | null;
  readonly enabled: boolean;
  readonly shortcut: { readonly character: string; readonly mask: number } | null;
  readonly press: () => boolean;
  readonly children: () => MenuItem[];
  /** Whether the item opens a submenu, even one AppKit fills only when it opens. */
  readonly hasSubmenu: () => boolean;
};

const LIBRARIES = {
  cf: "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
  cg: "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics",
  ax: "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  c: "/usr/lib/libSystem.B.dylib",
  sl: "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
  io: "/System/Library/Frameworks/ImageIO.framework/ImageIO",
} as const;
type Point = { readonly x: number; readonly y: number };
export type PointerWindow = { readonly id: number; readonly bounds: Rect };
/** CGEventField values AppKit reads when it cannot ask the window server about an event. */
const FIELD = {
  clickState: 1,
  sourcePid: 41,
  windowNumber: 51,
  /** The subtype of an AppKit-defined event, stored twice by +[NSEvent otherEventWithType:...]. */
  appKitSubtype: 83,
  appKitSubtypeCopy: 99,
  windowUnderPointer: 91,
  windowThatCanHandle: 92,
} as const;
const MOUSE_TYPE = {
  left: { move: 5, down: 1, up: 2, drag: 6 },
  right: { move: 5, down: 3, up: 4, drag: 7 },
} as const;
const UTF8 = 0x0800_0100;
/** kCGEventSourceStateHIDSystemState: hardware input only, never events posted to a process. */
const HID_SYSTEM_STATE = 1;
const CLOCK_UPTIME_RAW = 8;
/** Left, right and other mouse-down event types. */
const MOUSE_DOWN_TYPES = [1, 3, 25] as const;
/** kCGWindowListOptionIncludingWindow, and kCGWindowImageBoundsIgnoreFraming: no shadow. */
const ONE_WINDOW = 8;
const WITHOUT_SHADOW = 1;
/** kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little, the window server's layout. */
const BGRA = 2 | (2 << 12);
const HIGH_INTERPOLATION = 3;
/** _SLPSSetFrontProcessWithOptions modes: as if the user chose the app, and leave hidden apps hidden. */
const CPS_CAUSED_BY_USER = 0x200;
const CPS_DONT_UNHIDE = 0x800;

export async function loadMacNative() {
  const ffi = requireNative("ffi-rs") as Ffi;
  const { DataType: T } = ffi;
  for (const [library, path] of Object.entries(LIBRARIES)) ffi.open({ library, path });
  const call = <R>(
    library: keyof typeof LIBRARIES,
    funcName: string,
    retType: FfiParams["retType"],
    paramsType: FfiParams["paramsType"],
    paramsValue: unknown[],
  ) => ffi.load({ library, funcName, retType, paramsType, paramsValue }) as unknown as R;
  const Ref = T.BigInt;
  const strings = new Map<string, bigint>();
  const cfString = (value: string) => {
    let ref = strings.get(value);
    if (ref === undefined) {
      ref = call<bigint>(
        "cf",
        "CFStringCreateWithCString",
        Ref,
        [Ref, T.String, T.U32],
        [0n, value, UTF8],
      );
      strings.set(value, ref);
    }
    return ref;
  };
  const typeId = (ref: bigint) =>
    ref ? call<number>("cf", "CFGetTypeID", T.I64, [Ref], [ref]) : -1;
  const TYPE = {
    string: call<number>("cf", "CFStringGetTypeID", T.I64, [], []),
    number: call<number>("cf", "CFNumberGetTypeID", T.I64, [], []),
    array: call<number>("cf", "CFArrayGetTypeID", T.I64, [], []),
    boolean: call<number>("cf", "CFBooleanGetTypeID", T.I64, [], []),
  };
  const out = () => ffi.createPointer({ paramsType: [Ref], paramsValue: [0n] });
  const read = (pointer: ReturnType<typeof out>) =>
    ffi.restorePointer({ retType: [Ref], paramsValue: pointer })[0] as unknown as bigint;
  // CGPoint is two doubles, passed and returned by value. ffi-rs's types omit
  // the struct tag its runtime reads.
  const CGPoint = {
    x: T.Double,
    y: T.Double,
    ffiTypeTag: ffi.FFITypeTag.StackStruct,
  } as unknown as FfiParams["retType"];
  const CGRect = {
    x: T.Double,
    y: T.Double,
    width: T.Double,
    height: T.Double,
    ffiTypeTag: ffi.FFITypeTag.StackStruct,
  } as unknown as FfiParams["retType"];
  const cfTrue = () => {
    // RTLD_DEFAULT; kCFBooleanTrue is a data symbol holding the CFBooleanRef.
    const symbol = call<ReturnType<typeof out>[number]>(
      "c",
      "dlsym",
      T.External,
      [Ref, T.String],
      [-2n, "kCFBooleanTrue"],
    );
    return ffi.restorePointer({ retType: [Ref], paramsValue: [symbol] })[0] as unknown as bigint;
  };
  const toNumber = (ref: bigint) => {
    if (typeId(ref) !== TYPE.number) return null;
    const value = ffi.createPointer({ paramsType: [T.Double], paramsValue: [0] });
    call("cf", "CFNumberGetValue", T.Boolean, [Ref, T.I64, T.External], [ref, 13, value[0]]);
    return ffi.restorePointer({ retType: [T.Double], paramsValue: value })[0] as unknown as number;
  };
  const toBoolean = (ref: bigint) =>
    typeId(ref) === TYPE.boolean
      ? call<boolean>("cf", "CFBooleanGetValue", T.Boolean, [Ref], [ref])
      : null;
  const toString = (ref: bigint): string | null => {
    if (typeId(ref) !== TYPE.string) return null;
    const length = call<number>("cf", "CFStringGetLength", T.I64, [Ref], [ref]);
    const size =
      call<number>(
        "cf",
        "CFStringGetMaximumSizeForEncoding",
        T.I64,
        [T.I64, T.U32],
        [length, UTF8],
      ) + 1;
    const buffer = call<bigint>("c", "malloc", Ref, [T.I64], [size]);
    try {
      return call<boolean>(
        "cf",
        "CFStringGetCString",
        T.Boolean,
        [Ref, Ref, T.I64, T.U32],
        [ref, buffer, size, UTF8],
      )
        ? call<string>("c", "strdup", T.String, [Ref], [buffer])
        : null;
    } finally {
      call("c", "free", T.Void, [Ref], [buffer]);
    }
  };
  const toArray = (ref: bigint) => {
    if (typeId(ref) !== TYPE.array) return [];
    const count = call<number>("cf", "CFArrayGetCount", T.I64, [Ref], [ref]);
    return Array.from({ length: count }, (_, index) =>
      call<bigint>("cf", "CFArrayGetValueAtIndex", Ref, [Ref, T.I64], [ref, index]),
    );
  };
  const field = (dictionary: bigint, key: string) =>
    call<bigint>("cf", "CFDictionaryGetValue", Ref, [Ref, Ref], [dictionary, cfString(key)]);
  const attribute = (element: bigint, name: string) => {
    const value = out();
    const error = call<number>(
      "ax",
      "AXUIElementCopyAttributeValue",
      T.I32,
      [Ref, Ref, T.External],
      [element, cfString(name), value[0]],
    );
    return error === 0 ? read(value) : 0n;
  };
  const release = (ref: bigint) => call("cf", "CFRelease", T.Void, [Ref], [ref]);
  const post = (pid: number, event: bigint) => {
    call("cg", "CGEventPostToPid", T.Void, [T.I32, Ref], [pid, event]);
    release(event);
  };
  // Event timestamps are nanoseconds of uptime; mach_absolute_time ticks are 125/3 ns on Apple silicon.
  const timestamp = (event: bigint) =>
    call(
      "cg",
      "CGEventSetTimestamp",
      T.Void,
      [Ref, T.U64],
      [event, call<bigint>("c", "clock_gettime_nsec_np", T.U64, [T.U32], [CLOCK_UPTIME_RAW])],
    );
  const setField = (event: bigint, field: number, value: number) =>
    call("cg", "CGEventSetIntegerValueField", T.Void, [Ref, T.U32, T.I64], [event, field, value]);
  /** Makes a posted pointer event land in `window` at `point` as if routed there. */
  const address = (event: bigint, window: PointerWindow, point: Point) => {
    for (const field of [FIELD.windowNumber, FIELD.windowUnderPointer, FIELD.windowThatCanHandle])
      setField(event, field, window.id);
    setField(event, FIELD.sourcePid, NodeProcess.pid);
    call(
      "sl",
      "SLEventSetWindowLocation",
      T.Void,
      [Ref, CGPoint],
      [event, { x: point.x - window.bounds.x, y: point.y - window.bounds.y }],
    );
    timestamp(event);
  };
  const postMouse = (
    pid: number,
    window: PointerWindow,
    point: Point,
    transition: {
      kind: "move" | "down" | "up" | "drag";
      button: "left" | "right";
      clickState: number;
    },
  ) => {
    const event = call<bigint>(
      "cg",
      "CGEventCreateMouseEvent",
      Ref,
      [Ref, T.U32, CGPoint, T.U32],
      [
        0n,
        MOUSE_TYPE[transition.button][transition.kind],
        { x: point.x, y: point.y },
        transition.button === "left" ? 0 : 1,
      ],
    );
    if (transition.clickState) setField(event, FIELD.clickState, transition.clickState);
    address(event, window, point);
    post(pid, event);
  };
  const application = (pid: number) =>
    call<bigint>("ax", "AXUIElementCreateApplication", Ref, [T.I32], [pid]);
  const actionNames = (element: bigint) => {
    const names = out();
    return call<number>(
      "ax",
      "AXUIElementCopyActionNames",
      T.I32,
      [Ref, T.External],
      [element, names[0]],
    ) === 0
      ? toArray(read(names)).map(toString)
      : [];
  };

  const menuItem = (element: bigint): MenuItem => {
    const character = toString(attribute(element, "AXMenuItemCmdChar"));
    return {
      title: toString(attribute(element, "AXTitle")),
      enabled: toBoolean(attribute(element, "AXEnabled")) === true,
      shortcut: character
        ? {
            character: character.toLowerCase(),
            mask: toNumber(attribute(element, "AXMenuItemCmdModifiers")) ?? 0,
          }
        : null,
      press: () =>
        call<number>(
          "ax",
          "AXUIElementPerformAction",
          T.I32,
          [Ref, Ref],
          [element, cfString("AXPress")],
        ) === 0,
      // Menu bar items and menu items hold their items inside one AXMenu child.
      children: () =>
        toArray(attribute(element, "AXChildren")).flatMap((child) =>
          toString(attribute(child, "AXRole")) === "AXMenu"
            ? toArray(attribute(child, "AXChildren")).map(menuItem)
            : [menuItem(child)],
        ),
      hasSubmenu: () => toArray(attribute(element, "AXChildren")).length > 0,
    };
  };

  const int = () => ffi.createPointer({ paramsType: [T.I32], paramsValue: [0] });
  const readInt = (pointer: ReturnType<typeof int>) =>
    ffi.restorePointer({ retType: [T.I32], paramsValue: pointer })[0] as unknown as number;
  const psnCell = out();
  const connectionCell = int();
  const pidCell = int();
  let connection: number | undefined;
  // Never the Process Manager (GetProcessForPID, GetProcessPID) for this:
  // calling it registers the worker as an app that macOS can bring forward.
  const frontProcess = (): FrontProcess | undefined => {
    connection ??= call<number>("sl", "SLSMainConnectionID", T.I32, [], []);
    if (
      call<number>("sl", "_SLPSGetFrontProcess", T.I32, [T.External], [psnCell[0]]) !== 0 ||
      call<number>(
        "sl",
        "SLSGetConnectionIDForPSN",
        T.I32,
        [T.I32, T.External, T.External],
        [connection, psnCell[0], connectionCell[0]],
      ) !== 0 ||
      call<number>(
        "sl",
        "SLSConnectionGetPID",
        T.I32,
        [T.I32, T.External],
        [readInt(connectionCell), pidCell[0]],
      ) !== 0
    )
      return undefined;
    return { pid: readInt(pidCell), psn: read(psnCell) };
  };
  /** Asks `pid` to become the active app. True when the request was accepted. */
  const activate = (pid: number) =>
    call<number>(
      "ax",
      "AXUIElementSetAttributeValue",
      T.I32,
      [Ref, Ref, Ref],
      [application(pid), cfString("AXFrontmost"), cfTrue()],
    ) === 0;
  const secondsSince = (type: number) =>
    call<number>(
      "cg",
      "CGEventSourceSecondsSinceLastEventType",
      T.Double,
      [T.I32, T.U32],
      [HID_SYSTEM_STATE, type],
    );
  /** On-screen windows front to back from the window server, of one app or all of them. */
  const onScreenWindows = (only?: number): NativeWindow[] => {
    // kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements
    const list = call<bigint>("cg", "CGWindowListCopyWindowInfo", Ref, [T.U32, T.U32], [1 | 16, 0]);
    // Null outside a GUI session; CFRelease(NULL) would crash the worker.
    if (list === 0n) return [];
    const windows: NativeWindow[] = [];
    for (const entry of toArray(list)) {
      const pid = toNumber(field(entry, "kCGWindowOwnerPID"));
      if (pid === null || (only !== undefined && pid !== only)) continue;
      const bounds = field(entry, "kCGWindowBounds");
      const id = toNumber(field(entry, "kCGWindowNumber"));
      const rect = {
        x: toNumber(field(bounds, "X")),
        y: toNumber(field(bounds, "Y")),
        width: toNumber(field(bounds, "Width")),
        height: toNumber(field(bounds, "Height")),
      };
      if (
        id === null ||
        rect.x === null ||
        rect.y === null ||
        rect.width === null ||
        rect.height === null
      )
        continue;
      windows.push({
        id,
        pid,
        layer: toNumber(field(entry, "kCGWindowLayer")) ?? 0,
        bounds: rect as Rect,
      });
    }
    release(list);
    return windows;
  };

  return {
    /** On-screen windows of `pid`, front to back. */
    windows: (pid: number) => onScreenWindows(pid),
    /** Every app's normal on-screen windows, front to back. */
    stack: () => onScreenWindows().filter((window) => window.layer === 0),
    /**
     * Posts one pointer transition to `pid` only, addressed to `window` so the
     * app handles it where `point` lies. The app need not be in front and the
     * user's pointer stays where it is.
     */
    postMouse,
    /**
     * Tells `pid` it became (or stopped being) the active app, as the window server does, without
     * changing the real front app. A press posted to an app that believes it is inactive raises its
     * window above other inactive apps'; one posted while it believes it is active leaves it put.
     * The flags are what AppKit sets on an activation that names a window.
     */
    postActivation(pid: number, window: PointerWindow, active: boolean) {
      const event = call<bigint>("cg", "CGEventCreate", Ref, [Ref], [0n]);
      // NSEventTypeAppKitDefined; subtype 1 is activated, 2 deactivated.
      call("cg", "CGEventSetType", T.Void, [Ref, T.U32], [event, 13]);
      setField(event, FIELD.windowNumber, window.id);
      for (const field of [FIELD.appKitSubtype, FIELD.appKitSubtypeCopy])
        setField(event, field, active ? 1 : 2);
      if (active) call("cg", "CGEventSetFlags", T.Void, [Ref, T.U64], [event, 0xc0000]);
      timestamp(event);
      post(pid, event);
    },
    /**
     * Makes `window` the key window of `pid`, which must believe it is active,
     * with a click just past the window's bottom-left corner that reaches no
     * view. The activation alone leaves no window key, and Chromium drops
     * mouse moves unless its window is key or main.
     */
    postKeyWindowClick(pid: number, window: PointerWindow) {
      const outside = { x: window.bounds.x - 1, y: window.bounds.y + window.bounds.height + 1 };
      postMouse(pid, window, outside, { kind: "down", button: "left", clickState: 1 });
      postMouse(pid, window, outside, { kind: "up", button: "left", clickState: 1 });
    },
    /** Posts one scroll wheel event to `pid` only, in pixels, at `point` of `window`. */
    postScroll(
      pid: number,
      window: PointerWindow,
      point: Point,
      wheel: { vertical: number; horizontal: number },
    ) {
      // kCGScrollEventUnitPixel, two wheels: vertical first. CGEventCreateScrollWheelEvent is
      // variadic, which arm64 passes on the stack, so its fixed-argument twin is called instead.
      const event = call<bigint>(
        "cg",
        "CGEventCreateScrollWheelEvent2",
        Ref,
        [Ref, T.U32, T.U32, T.I32, T.I32, T.I32],
        [0n, 0, 2, wheel.vertical, wheel.horizontal, 0],
      );
      call("cg", "CGEventSetLocation", T.Void, [Ref, CGPoint], [event, { x: point.x, y: point.y }]);
      address(event, window, point);
      post(pid, event);
    },
    /**
     * Presses, through accessibility, the element of `pid` at a screen point or
     * its nearest ancestor that offers AXPress. Chromium and WebKit dispatch
     * that as a real click on the element, in the background. False when
     * nothing there is pressable.
     */
    pressAt(pid: number, point: Point): boolean {
      const element = out();
      if (
        call<number>(
          "ax",
          "AXUIElementCopyElementAtPosition",
          T.I32,
          [Ref, T.Float, T.Float, T.External],
          [application(pid), point.x, point.y, element[0]],
        ) !== 0
      )
        return false;
      let current = read(element);
      for (let level = 0; current && level < 4; level++) {
        if (actionNames(current).includes("AXPress")) {
          return (
            call<number>(
              "ax",
              "AXUIElementPerformAction",
              T.I32,
              [Ref, Ref],
              [current, cfString("AXPress")],
            ) === 0
          );
        }
        current = attribute(current, "AXParent");
      }
      return false;
    },
    /**
     * Whether `pid` already exposes its web content fully. Chromium and WebKit
     * list actions such as AXPress on web elements only once an assistive app
     * has asked for the enhanced interface. Electron reads this back as set
     * once asked, but never AXManualAccessibility, so that cannot be the check.
     */
    webAccessibilityEnabled: (pid: number) =>
      toBoolean(attribute(application(pid), "AXEnhancedUserInterface")) === true,
    /**
     * Whether `pid` is an Electron app: only Electron answers
     * AXManualAccessibility. Its Chromium lists AXPress on web elements as soon
     * as any assistive app reads them, but performing it does nothing until
     * web accessibility is enabled.
     */
    isElectron: (pid: number) =>
      toBoolean(attribute(application(pid), "AXManualAccessibility")) !== null,
    /**
     * Asks `pid` to expose its web content fully: AXEnhancedUserInterface for
     * Chromium and WebKit, AXManualAccessibility for Electron. Chromium reports
     * an error for the first yet honors it, so the result is not meaningful.
     */
    enableWebAccessibility(pid: number) {
      for (const name of ["AXEnhancedUserInterface", "AXManualAccessibility"])
        call<number>(
          "ax",
          "AXUIElementSetAttributeValue",
          T.I32,
          [Ref, Ref, Ref],
          [application(pid), cfString(name), cfTrue()],
        );
    },
    /**
     * Posts one key transition to `pid` only. The app need not be in front.
     * `text` replaces the characters the key would produce, so text typed this
     * way does not depend on the keyboard layout.
     */
    postKey(pid: number, keyCode: number, down: boolean, flags: number, text?: string) {
      const event = call<bigint>(
        "cg",
        "CGEventCreateKeyboardEvent",
        Ref,
        [Ref, T.U32, T.Boolean],
        [0n, keyCode, down],
      );
      call("cg", "CGEventSetFlags", T.Void, [Ref, T.U64], [event, flags]);
      if (text) {
        const units = Buffer.from(text, "utf16le");
        call(
          "cg",
          "CGEventKeyboardSetUnicodeString",
          T.Void,
          [Ref, T.I64, T.U8Array],
          [event, units.length / 2, units],
        );
      }
      post(pid, event);
    },
    /** The process owning the topmost accessibility element at a screen point. */
    pidAt(point: readonly [number, number]): number | undefined {
      const system = call<bigint>("ax", "AXUIElementCreateSystemWide", Ref, [], []);
      const element = out();
      if (
        call<number>(
          "ax",
          "AXUIElementCopyElementAtPosition",
          T.I32,
          [Ref, T.Float, T.Float, T.External],
          [system, point[0], point[1], element[0]],
        ) !== 0
      )
        return undefined;
      const pid = ffi.createPointer({ paramsType: [T.I32], paramsValue: [0] });
      if (
        call<number>(
          "ax",
          "AXUIElementGetPid",
          T.I32,
          [Ref, T.External],
          [read(element), pid[0]],
        ) !== 0
      )
        return undefined;
      return ffi.restorePointer({ retType: [T.I32], paramsValue: pid })[0] as unknown as number;
    },
    /** Whether this process may read and drive other apps (Accessibility). */
    isAccessibilityTrusted: () => call<boolean>("ax", "AXIsProcessTrusted", T.Boolean, [], []),
    /** Whether this process may capture other apps' windows (Screen Recording). */
    canCaptureScreen: () =>
      call<boolean>("cg", "CGPreflightScreenCaptureAccess", T.Boolean, [], []),
    /**
     * Writes one window, at most `maxSide` pixels on its long edge, as a PNG at `path`, in this
     * process: about 10-30 ms where `screencapture` and `sips` take 100-250. Undefined when the
     * window server gives no image within `timeoutMs`, or none at all, such as for a window on
     * another Space.
     */
    windowPng: async (windowId: number, maxSide: number, path: string, timeoutMs: number) => {
      // On macOS 26 the window server can route this through ScreenCaptureKit and wait up to
      // 30 seconds; it runs on its own thread so the caller can give up and use screencapture.
      const capture = ffi.load({
        library: "cg",
        funcName: "CGWindowListCreateImage",
        retType: Ref,
        paramsType: [CGRect, T.U32, T.U32, T.U32],
        paramsValue: [
          { x: Infinity, y: Infinity, width: 0, height: 0 },
          ONE_WINDOW,
          windowId,
          WITHOUT_SHADOW,
        ],
        runInNewThread: true,
      }) as unknown as Promise<bigint>;
      const image = await Promise.race([
        capture,
        NodeTimersPromises.setTimeout(timeoutMs, undefined, { ref: false }),
      ]);
      if (image === undefined) {
        // An image that arrives after the caller gave up is freed, not returned.
        capture.then((late) => late && release(late)).catch(() => undefined);
        return undefined;
      }
      if (!image) return undefined;
      let shown = image;
      let context = 0n;
      try {
        let width = call<number>("cg", "CGImageGetWidth", T.I64, [Ref], [image]);
        let height = call<number>("cg", "CGImageGetHeight", T.I64, [Ref], [image]);
        if (width < 1 || height < 1) return undefined;
        const scale = maxSide / Math.max(width, height);
        if (scale < 1) {
          width = Math.max(1, Math.round(width * scale));
          height = Math.max(1, Math.round(height * scale));
          const space = call<bigint>("cg", "CGImageGetColorSpace", Ref, [Ref], [image]);
          context = call<bigint>(
            "cg",
            "CGBitmapContextCreate",
            Ref,
            [Ref, T.I64, T.I64, T.I64, T.I64, Ref, T.U32],
            [0n, width, height, 8, 0, space, BGRA],
          );
          if (!context) return undefined;
          call(
            "cg",
            "CGContextSetInterpolationQuality",
            T.Void,
            [Ref, T.I32],
            [context, HIGH_INTERPOLATION],
          );
          call(
            "cg",
            "CGContextDrawImage",
            T.Void,
            [Ref, CGRect, Ref],
            [context, { x: 0, y: 0, width, height }, image],
          );
          shown = call<bigint>("cg", "CGBitmapContextCreateImage", Ref, [Ref], [context]);
          if (!shown) return undefined;
        }
        const url = call<bigint>(
          "cf",
          "CFURLCreateFromFileSystemRepresentation",
          Ref,
          [Ref, T.String, T.I64, T.Boolean],
          [0n, path, Buffer.byteLength(path), false],
        );
        if (!url) return undefined;
        const destination = call<bigint>(
          "io",
          "CGImageDestinationCreateWithURL",
          Ref,
          [Ref, Ref, T.I64, Ref],
          [url, cfString("public.png"), 1, 0n],
        );
        release(url);
        if (!destination) return undefined;
        call("io", "CGImageDestinationAddImage", T.Void, [Ref, Ref, Ref], [destination, shown, 0n]);
        const written = call<boolean>(
          "io",
          "CGImageDestinationFinalize",
          T.Boolean,
          [Ref],
          [destination],
        );
        release(destination);
        return written ? { width, height } : undefined;
      } finally {
        if (shown && shown !== image) release(shown);
        if (context) release(context);
        release(image);
      }
    },
    /** Delivered button releases, including synthesized input, in this login session. */
    pointerReleaseCount: (button: "left" | "right") =>
      call<number>(
        "cg",
        "CGEventSourceCounterForEventType",
        T.U32,
        [T.I32, T.U32],
        [0, button === "left" ? 2 : 4],
      ),
    /** A left-button drag event. AppKit text selection requires a click count of one. */
    postDrag(point: { x: number; y: number }, phase: "down" | "move" | "up") {
      const event = call<bigint>(
        "cg",
        "CGEventCreateMouseEvent",
        Ref,
        [Ref, T.U32, CGPoint, T.U32],
        [0n, phase === "down" ? 1 : phase === "up" ? 2 : 6, point, 0],
      );
      try {
        // kCGMouseEventClickState. Leaving this at zero moves the cursor but
        // TextEdit ignores the drag for selection.
        call("cg", "CGEventSetIntegerValueField", T.Void, [Ref, T.U32, T.I64], [event, 1, 1]);
        call("cg", "CGEventPost", T.Void, [T.U32, Ref], [0, event]);
      } finally {
        release(event);
      }
    },
    /** The pointer's location in global logical points. */
    pointer(): { x: number; y: number } {
      const event = call<bigint>("cg", "CGEventCreate", Ref, [Ref], [0n]);
      const point = call<{ x: number; y: number }>(
        "cg",
        "CGEventGetLocation",
        CGPoint,
        [Ref],
        [event],
      );
      release(event);
      return { x: point.x, y: point.y };
    },
    frontProcess,
    frontmostPid: () => frontProcess()?.pid,
    /**
     * Puts `app` back in front with `window` on top, as the window server does when the user picks
     * it, falling back to the app's own window choice, then to accessibility. AXFrontmost alone waits
     * on the app, which can block for the whole accessibility timeout, and raises all its windows.
     */
    bringToFront(app: FrontProcess, window: number): boolean {
      const psn = ffi.createPointer({ paramsType: [Ref], paramsValue: [app.psn] });
      const front = (id: number) =>
        call<number>(
          "sl",
          "_SLPSSetFrontProcessWithOptions",
          T.I32,
          [T.External, T.U32, T.U32],
          [psn[0], id, CPS_CAUSED_BY_USER | CPS_DONT_UNHIDE],
        ) === 0;
      return front(window) || (window !== 0 && front(0)) || activate(app.pid);
    },
    /** Seconds since the user last pressed a mouse button; posted events do not count. */
    secondsSinceUserClick: () => Math.min(...MOUSE_DOWN_TYPES.map(secondsSince)),
    /** Whether the user holds the key with this virtual key code down. */
    keyHeld: (keyCode: number) =>
      call<boolean>(
        "cg",
        "CGEventSourceKeyState",
        T.Boolean,
        [T.I32, T.I16],
        [HID_SYSTEM_STATE, keyCode],
      ),
    /** The value and selected text of `pid`'s focused element; xa11y can't read a selection. */
    focusedText(pid: number) {
      const focused = attribute(application(pid), "AXFocusedUIElement");
      return focused
        ? {
            value: toString(attribute(focused, "AXValue")),
            selected: toString(attribute(focused, "AXSelectedText")),
          }
        : null;
    },
    /** Whether `pid`'s focused element is a password field. */
    focusedIsSecure(pid: number) {
      const focused = attribute(application(pid), "AXFocusedUIElement");
      return (
        !!focused &&
        /password|secure/i.test(
          `${toString(attribute(focused, "AXRole"))} ${toString(attribute(focused, "AXSubrole"))}`,
        )
      );
    },
    /** Top-level menu bar items of `pid`. xa11y's tree omits the menu bar. */
    menuBar(pid: number): MenuItem[] {
      const app = call<bigint>("ax", "AXUIElementCreateApplication", Ref, [T.I32], [pid]);
      const bar = attribute(app, "AXMenuBar");
      return bar ? toArray(attribute(bar, "AXChildren")).map(menuItem) : [];
    },
  };
}
export type MacNative = Awaited<ReturnType<typeof loadMacNative>>;
