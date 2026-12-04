import { act, memo } from "react";
import { createRoot } from "react-dom/client";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../../../persistence/mobile-preferences";

const bootPrefsState = vi.hoisted(() => ({ current: null as Preferences | null }));
const preferencesAtomRef = vi.hoisted(() => ({
  atom: null as Atom.Writable<AsyncResult.AsyncResult<Preferences, never>> | null,
}));

vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Appearance: {
    getColorScheme: () => "dark",
    addChangeListener: () => ({ remove: () => {} }),
    setColorScheme: () => {},
  },
  Platform: { OS: "ios", select: (v: Record<string, unknown>) => v.ios ?? v.default },
  useColorScheme: () => "dark",
}));

vi.mock("expo-device", () => ({ manufacturer: "Apple" }));

vi.mock("uniwind", () => ({
  Uniwind: {
    hasAdaptiveThemes: true,
    currentTheme: "dark",
    setTheme: vi.fn(),
    updateCSSVariables: vi.fn(),
  },
}));

vi.mock("../../../persistence/mobile-preferences", () => ({
  readInitialPreferencesSync: () => bootPrefsState.current,
}));

vi.mock("../../../state/preferences", async () => {
  const { Atom: ReactivityAtom, AsyncResult: ReactivityResult } = await import("effect/reactivity");
  const atom = ReactivityAtom.make<AsyncResult.AsyncResult<Preferences, never>>(
    ReactivityResult.initial(),
  ).pipe(ReactivityAtom.keepAlive);
  preferencesAtomRef.atom = atom;
  return {
    mobilePreferencesAtom: atom,
    saveMobilePreferences: { label: "mobile:preferences:save" },
  };
});

import {
  AppearancePreferencesProvider,
  useAndroidFloatingTabs,
  useAppearancePreferences,
  useAppearancePreferencesReady,
} from "./AppearancePreferencesProvider";

function mountTestRoot() {
  const doc = { nodeType: 9, addEventListener() {}, removeEventListener() {} };
  const container = {
    nodeType: 1,
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(container as unknown as HTMLElement);
  return {
    root,
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

describe("AppearancePreferencesProvider", () => {
  it("hydrates from bootSnapshot.preferences on Frame 1 and avoids consumer re-renders when stored preferences match", async () => {
    using mounted = mountTestRoot();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    bootPrefsState.current = {
      themeMode: "dark",
      darkThemeId: "t3-code",
      fontId: "dm-sans",
      baseFontSize: 16,
    };
    registry.set(preferencesAtomRef.atom!, AsyncResult.initial());

    const readyValues: boolean[] = [];
    let consumerRenders = 0;
    let observedFontId = "";
    let observedThemeMode = "";
    let observedIsReady = false;

    const ReadyProbe = memo(function ReadyProbe() {
      readyValues.push(useAppearancePreferencesReady());
      return null;
    });
    const AppearanceConsumer = memo(function AppearanceConsumer() {
      consumerRenders += 1;
      const prefs = useAppearancePreferences();
      observedFontId = prefs.fontId;
      observedThemeMode = prefs.themeMode;
      observedIsReady = prefs.isReady;
      return null;
    });

    await act(async () => {
      mounted.root.render(
        <RegistryContext value={registry}>
          <AppearancePreferencesProvider>
            <ReadyProbe />
            <AppearanceConsumer />
          </AppearancePreferencesProvider>
        </RegistryContext>,
      );
    });

    expect(readyValues).toEqual([true]);
    expect(consumerRenders).toBe(1);
    expect(observedFontId).toBe("dm-sans");
    expect(observedThemeMode).toBe("dark");
    expect(observedIsReady).toBe(true);

    // Async SQLite preference load settles with the same appearance values: zero consumer re-renders.
    await act(async () => {
      registry.set(
        preferencesAtomRef.atom!,
        AsyncResult.success({
          themeMode: "dark",
          darkThemeId: "t3-code",
          fontId: "dm-sans",
          baseFontSize: 16,
        }),
      );
    });

    expect(readyValues).toEqual([true]);
    expect(consumerRenders).toBe(1);
  });

  it("isolates readiness transitions in AppearancePreferencesReadyContext without re-rendering AppearancePreferencesContext consumers", async () => {
    using mounted = mountTestRoot();
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    bootPrefsState.current = null;
    registry.set(preferencesAtomRef.atom!, AsyncResult.initial());

    const readyValues: boolean[] = [];
    let floatingTabsRenders = 0;

    const ReadyProbe = memo(function ReadyProbe() {
      readyValues.push(useAppearancePreferencesReady());
      return null;
    });
    const FloatingTabsProbe = memo(function FloatingTabsProbe() {
      floatingTabsRenders += 1;
      useAndroidFloatingTabs();
      return null;
    });

    await act(async () => {
      mounted.root.render(
        <RegistryContext value={registry}>
          <AppearancePreferencesProvider>
            <ReadyProbe />
            <FloatingTabsProbe />
          </AppearancePreferencesProvider>
        </RegistryContext>,
      );
    });

    expect(readyValues).toEqual([false]);
    expect(floatingTabsRenders).toBe(1);

    await act(async () => {
      registry.set(preferencesAtomRef.atom!, AsyncResult.success({}));
    });

    expect(readyValues).toEqual([false, true]);
    expect(floatingTabsRenders).toBe(1);
  });
});
