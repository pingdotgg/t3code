import { SHORTCUT_LAYOUT_CODES } from "./keybindingMatching.ts";
import type { ShortcutKeyboardLayoutMap } from "./keybindings.ts";

interface KeyboardLayoutSource extends Partial<
  Pick<EventTarget, "addEventListener" | "removeEventListener">
> {
  getLayoutMap(): Promise<ShortcutKeyboardLayoutMap>;
}

let keyboardLayoutMap: ShortcutKeyboardLayoutMap | undefined;

export function getKeyboardLayoutMap() {
  return keyboardLayoutMap;
}

// Option changes event.key to a symbol on macOS; the layout map recovers the
// letter printed on that key without assuming a US physical layout.
export function trackKeyboardLayout(
  keyboard = (navigator as Navigator & { keyboard?: KeyboardLayoutSource }).keyboard,
  focusTarget: EventTarget | undefined = typeof window === "undefined" ? undefined : window,
  // The desktop preview matches shortcuts in the main process, which has no layout map of its own.
  onChange?: (layout: Readonly<Record<string, string>>) => void,
) {
  let revision = 0;
  const setLayout = (layout: ShortcutKeyboardLayoutMap | undefined) => {
    keyboardLayoutMap = layout;
    onChange?.(
      Object.fromEntries(
        SHORTCUT_LAYOUT_CODES.flatMap((code) => {
          const key = layout?.get(code);
          return key === undefined ? [] : [[code, key]];
        }),
      ),
    );
  };
  const refresh = async (clearMap: boolean) => {
    const request = ++revision;
    if (clearMap) setLayout(undefined);
    try {
      const layout = await keyboard?.getLayoutMap();
      if (request === revision) setLayout(layout);
    } catch {
      // A failed focus refresh keeps the last layout; a layout change already cleared it.
    }
  };
  const onLayoutChange = () => void refresh(true);
  const onFocus = () => void refresh(false);
  void refresh(true);
  keyboard?.addEventListener?.("layoutchange", onLayoutChange);
  focusTarget?.addEventListener("focus", onFocus);
  return () => {
    revision++;
    keyboardLayoutMap = undefined;
    keyboard?.removeEventListener?.("layoutchange", onLayoutChange);
    focusTarget?.removeEventListener("focus", onFocus);
  };
}
