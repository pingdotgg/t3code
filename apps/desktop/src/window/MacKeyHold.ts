import * as NodeModule from "node:module";

// CGEventTypes.h: kCGEventSourceStateCombinedSessionState and kCGEventKeyUp.
const COMBINED_SESSION_STATE = 0;
const KEY_UP_EVENT = 11;
// HIToolbox/Events.h: every key that can type a letter, in any layout, has a virtual key code up to kVK_ANSI_Grave.
const LAST_TYPING_KEY_CODE = 0x32;

interface MacKeyboard {
  readonly isDown: (keyCode: number) => boolean;
  readonly releaseCount: () => number;
}

type MacKeyHoldFfi = Pick<typeof import("ffi-rs"), "DataType" | "load" | "open">;

let macKeyboard: MacKeyboard | null | undefined;

const openMacKeyboard = ({ DataType, load, open }: MacKeyHoldFfi): MacKeyboard => {
  const library = "t3-macos-core-graphics";
  open({ library, path: "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics" });
  return {
    isDown: (keyCode) =>
      load({
        library,
        funcName: "CGEventSourceKeyState",
        retType: DataType.Boolean,
        paramsType: [DataType.I32, DataType.I32],
        paramsValue: [COMBINED_SESSION_STATE, keyCode],
      }),
    releaseCount: () =>
      load({
        library,
        funcName: "CGEventSourceCounterForEventType",
        retType: DataType.U32,
        paramsType: [DataType.I32, DataType.I32],
        paramsValue: [COMBINED_SESSION_STATE, KEY_UP_EVENT],
      }),
  };
};

const loadMacKeyboard = (): MacKeyboard | null => {
  if (macKeyboard !== undefined) return macKeyboard;
  try {
    // Desktop main bundles to CJS where __filename is defined and import.meta is stripped.
    const requireFromHere = NodeModule.createRequire(
      typeof __filename === "string" ? __filename : import.meta.url,
    );
    macKeyboard = openMacKeyboard(requireFromHere("ffi-rs") as MacKeyHoldFfi);
  } catch {
    macKeyboard = null;
  }
  return macKeyboard;
};

/**
 * Call on a keydown. The returned check is true while the keys down at that moment have all stayed
 * down, including releases macOS never sends the app. It is false when the state cannot be read.
 */
export function watchMacKeyHold(ffi?: MacKeyHoldFfi): () => boolean {
  try {
    const keyboard = ffi === undefined ? loadMacKeyboard() : openMacKeyboard(ffi);
    if (keyboard === null) return () => false;
    const releases = keyboard.releaseCount();
    const pressed = Array.from({ length: LAST_TYPING_KEY_CODE + 1 }, (_, code) => code).filter(
      keyboard.isDown,
    );
    if (pressed.length === 0) return () => false;
    return () => {
      try {
        return keyboard.releaseCount() === releases && pressed.every(keyboard.isDown);
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}
