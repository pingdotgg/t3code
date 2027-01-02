// CGEventTypes.h: kCGEventSourceStateCombinedSessionState and kCGEventKeyUp.
const COMBINED_SESSION_STATE = 0;
const KEY_UP_EVENT = 11;
// HIToolbox/Events.h: every key that can type a letter, in any layout, has a virtual key code up to kVK_ANSI_Grave.
const LAST_TYPING_KEY_CODE = 0x32;
// CGEventTypes.h: kCGEventFlagMaskCommand.
const COMMAND_FLAG = 0x0010_0000n;

interface MacKeyboard {
  readonly isDown: (keyCode: number) => boolean;
  readonly isCommandDown: () => boolean;
  readonly releaseCount: () => number;
}

let macKeyboard: Promise<MacKeyboard> | undefined;

export const loadMacKeyboard = (): Promise<MacKeyboard> =>
  (macKeyboard ??= import("ffi-rs").then(({ DataType, load, open }) => {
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
      isCommandDown: () => {
        const flags = load({
          library,
          funcName: "CGEventSourceFlagsState",
          retType: DataType.BigInt,
          paramsType: [DataType.I32],
          paramsValue: [COMBINED_SESSION_STATE],
        }) as bigint;
        return (flags & COMMAND_FLAG) !== 0n;
      },
      releaseCount: () =>
        load({
          library,
          funcName: "CGEventSourceCounterForEventType",
          retType: DataType.U32,
          paramsType: [DataType.I32, DataType.I32],
          paramsValue: [COMBINED_SESSION_STATE, KEY_UP_EVENT],
        }),
    };
  }));

/**
 * Call on a keydown. The returned check is true while the keys down at that moment have all stayed
 * down, including releases macOS never sends the app. It is false when the state cannot be read.
 */
export function watchMacKeyHold(): () => boolean {
  let isHeld = () => false;
  void loadMacKeyboard().then(
    (keyboard) => {
      const releases = keyboard.releaseCount();
      const pressed = Array.from({ length: LAST_TYPING_KEY_CODE + 1 }, (_, code) => code).filter(
        keyboard.isDown,
      );
      isHeld = () =>
        pressed.length > 0 &&
        keyboard.releaseCount() === releases &&
        pressed.every(keyboard.isDown);
    },
    () => {},
  );
  return () => isHeld();
}
