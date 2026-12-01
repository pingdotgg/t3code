import { expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  listeners: new Map<string, Set<(state?: string) => void>>(),
  paletteReads: 0,
  emit(event: string, state?: string) {
    for (const listener of this.listeners.get(event) ?? []) listener(state);
  },
}));

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: (event: string, listener: (state?: string) => void) => {
      const listeners = native.listeners.get(event) ?? new Set();
      listeners.add(listener);
      native.listeners.set(event, listeners);
      return { remove: () => listeners.delete(listener) };
    },
  },
  Appearance: { getColorScheme: () => "light", setColorScheme: () => undefined },
  PixelRatio: { getFontScale: () => 1 },
  Platform: { OS: "android", select: (options: { android?: unknown }) => options.android },
  useColorScheme: () => "light",
}));
vi.mock("expo-device", () => ({ manufacturer: "Google" }));
vi.mock("uniwind", () => ({ Uniwind: { updateCSSVariables: () => undefined } }));
vi.mock("../../../lib/materialYouPalette", () => ({
  isSystemColorsAvailable: true,
  readSystemColorPalettes: () => {
    native.paletteReads += 1;
    return null;
  },
}));
vi.mock("../../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.initial()), saveMobilePreferences: {} };
});
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => () => undefined }));

import { installAppearanceRuntime } from "./AppearancePreferencesProvider";

it("reads the wallpaper palettes once each time the app comes back", () => {
  const uninstall = installAppearanceRuntime();
  native.paletteReads = 0;

  // Android reports a resume as both an active app state and a focused window.
  native.emit("change", "active");
  native.emit("focus");
  expect(native.paletteReads).toBe(1);
  uninstall();
});
