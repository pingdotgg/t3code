import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { dispatchHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import {
  ModelPresetRail,
  resolveAndroidPresetRailBounds,
  type ModelPresetRailHandle,
} from "./ModelPresetRail";

type GestureEvent = { x: number; canceled: boolean };
type GestureHandlers = {
  onActivate?: (event: GestureEvent) => void;
  onUpdate?: (event: GestureEvent) => void;
  onDeactivate?: (event: GestureEvent) => void;
};
type AccessibilityEvent = { nativeEvent: { actionName: string } };

const harness = vi.hoisted(() => ({
  pan: {} as GestureHandlers,
  tap: {} as GestureHandlers,
  layout: (_event: { nativeEvent: { layout: { width: number } } }) => {},
  accessibility: (_event: AccessibilityEvent) => {},
  selectionAsync: vi.fn(async () => {}),
}));

vi.mock("expo-haptics", () => ({ selectionAsync: harness.selectionAsync }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  // The testing entry renders the English source with no provider and no React.
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT };
});
vi.mock("react-native", () => ({
  View: ({
    children,
    onLayout,
    onAccessibilityAction,
  }: {
    children?: ReactNode;
    onLayout?: typeof harness.layout;
    onAccessibilityAction?: typeof harness.accessibility;
  }) => {
    if (onLayout) harness.layout = onLayout;
    if (onAccessibilityAction) harness.accessibility = onAccessibilityAction;
    return <div>{children}</div>;
  },
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { children?: ReactNode }) => children,
  useCompetingGestures: () => ({}),
  usePanGesture: (handlers: GestureHandlers) => (harness.pan = handlers),
  useTapGesture: (handlers: GestureHandlers) => (harness.tap = handlers),
}));
vi.mock("react-native-reanimated", async () => {
  const { useState } = await import("react");
  return {
    default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
    FadeIn: { duration: () => ({}) },
    runOnJS: (callback: unknown) => callback,
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    withSpring: (value: number) => value,
    withTiming: (value: number) => value,
    useSharedValue: <T,>(initial: T) =>
      useState(() => {
        let value = initial;
        return { get: () => value, set: (next: T) => void (value = next) };
      })[0],
  };
});
vi.mock("../../components/ModelBrandIcon", () => ({
  ModelBrandIcon: ({ model }: { model: string }) => <span data-model={model} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => <span /> }));
vi.mock("../../components/ui/GlassSurface", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../lib/designTokens", () => ({ MOBILE_MOTION: { adjust: 0, enter: 0, exit: 0 } }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));

const CODEX = {
  id: "first",
  selectionKey: "codex",
  label: "Codex",
  effort: "Medium",
  model: "gpt-6.2-astra",
  driver: "codex",
  accentColor: undefined,
  iconUrl: undefined,
  available: true,
};
const CLAUDE = {
  ...CODEX,
  id: "second",
  selectionKey: "claude",
  label: "Claude",
  effort: "High",
  model: "claude-opus-5-5",
  driver: "claudeAgent",
};
const ANTIGRAVITY = {
  ...CODEX,
  id: "third",
  selectionKey: "agy",
  label: "Antigravity",
  effort: "Low",
  model: "gemini-4-neon",
  driver: "antigravity",
};
const LAST = 286;

function setup(stops = [CODEX, CLAUDE, ANTIGRAVITY]) {
  const container = document.createElement("div");
  const root = createRoot(container);
  let currentActions: ModelPresetRailHandle | null = null;
  const registerActions = (actions: ModelPresetRailHandle | null) => {
    currentActions = actions;
  };
  const onApply = vi.fn();
  const onDismiss = vi.fn();
  harness.selectionAsync.mockClear();
  const render = (nextStops: typeof stops) =>
    act(() =>
      root.render(
        <ModelPresetRail
          registerActions={registerActions}
          activeModel={CODEX}
          currentPresetId={CODEX.id}
          stops={nextStops}
          onApply={onApply}
          onDismiss={onDismiss}
        />,
      ),
    );
  render(stops);
  act(() => harness.layout({ nativeEvent: { layout: { width: 295 } } }));
  return {
    container,
    confirm: () => currentActions?.confirm(),
    render,
    onApply,
    onDismiss,
    tap: (x: number) => act(() => harness.tap.onDeactivate?.({ x, canceled: false })),
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

describe("ModelPresetRail", () => {
  it("previews taps and drags without closing, then applies once when confirmed", () => {
    using screen = setup();
    screen.tap(LAST);
    expect(screen.container.textContent).toBe("AntigravityLow");
    expect(screen.container.querySelector('[data-model="gemini-4-neon"]')).not.toBeNull();

    act(() => {
      harness.pan.onActivate?.({ x: LAST, canceled: false });
      harness.pan.onUpdate?.({ x: 152, canceled: false });
      harness.pan.onDeactivate?.({ x: 152, canceled: false });
    });
    expect(screen.container.textContent).toBe("ClaudeHigh");
    expect(harness.selectionAsync).toHaveBeenCalledTimes(2);
    expect(screen.onApply).not.toHaveBeenCalled();
    expect(screen.onDismiss).not.toHaveBeenCalled();

    act(() => {
      screen.confirm();
      dispatchHardwareKeyboardCommand("modelPresetConfirm");
    });
    expect(screen.onApply).toHaveBeenCalledExactlyOnceWith({
      id: CLAUDE.id,
      selectionKey: CLAUDE.selectionKey,
    });
    expect(screen.onDismiss).toHaveBeenCalledTimes(1);
  });

  it("allows direct taps on all seven stops on a narrow composer", () => {
    const stops = Array.from({ length: 7 }, (_, index) => ({
      ...CODEX,
      id: `preset-${index}`,
      selectionKey: `model-${index}`,
      label: `Preset ${index}`,
    }));
    using screen = setup(stops);
    for (const [index, stop] of stops.entries()) {
      screen.tap(17 + ((LAST - 17) * index) / 6);
      expect(screen.container.textContent).toBe(`${stop.label}${stop.effort}`);
    }
    expect(screen.onApply).not.toHaveBeenCalled();
    expect(screen.onDismiss).not.toHaveBeenCalled();
  });

  it("keeps a preview tied to its original preset when order changes", () => {
    using screen = setup();
    screen.tap(LAST);
    screen.render([ANTIGRAVITY, CODEX, CLAUDE]);
    expect(screen.container.textContent).toBe("AntigravityLow");
    act(() => dispatchHardwareKeyboardCommand("modelPresetConfirm"));
    expect(screen.onApply).toHaveBeenCalledExactlyOnceWith({
      id: ANTIGRAVITY.id,
      selectionKey: ANTIGRAVITY.selectionKey,
    });
  });

  it("does not apply a preview after its preset selection changes", () => {
    using screen = setup();
    screen.tap(LAST);
    screen.render([CODEX, CLAUDE, { ...ANTIGRAVITY, selectionKey: "new-model" }]);
    act(() => screen.confirm());
    expect(screen.onApply).not.toHaveBeenCalled();
    expect(screen.onDismiss).toHaveBeenCalledTimes(1);
  });

  it("keeps the last available preview when browsing an unavailable preset", () => {
    using screen = setup([CODEX, CLAUDE, { ...ANTIGRAVITY, available: false }]);
    screen.tap(152);
    screen.tap(LAST);
    expect(screen.container.textContent).toBe("AntigravityUnavailable");
    act(() => harness.accessibility({ nativeEvent: { actionName: "activate" } }));
    expect(screen.onApply).toHaveBeenCalledExactlyOnceWith({
      id: CLAUDE.id,
      selectionKey: CLAUDE.selectionKey,
    });
  });

  it("accepts a retapped preview when its provider becomes available", () => {
    using screen = setup([CODEX, CLAUDE, { ...ANTIGRAVITY, available: false }]);
    screen.tap(LAST);
    screen.render([CODEX, CLAUDE, ANTIGRAVITY]);
    screen.tap(LAST);
    act(() => screen.confirm());
    expect(screen.onApply).toHaveBeenCalledExactlyOnceWith({
      id: ANTIGRAVITY.id,
      selectionKey: ANTIGRAVITY.selectionKey,
    });
  });

  it("cancels from Escape without applying the preview", () => {
    using screen = setup();
    screen.tap(LAST);
    act(() => dispatchHardwareKeyboardCommand("paletteDismiss"));
    act(() => screen.confirm());
    expect(screen.onApply).not.toHaveBeenCalled();
    expect(screen.onDismiss).toHaveBeenCalledTimes(1);
  });

  it("computes Android portal bounds from the host top to the collapsed composer bottom", () => {
    expect(resolveAndroidPresetRailBounds({ x: 12, y: 640, width: 388, height: 48 })).toEqual({
      left: 12,
      width: 388,
      height: 688,
    });
    expect(resolveAndroidPresetRailBounds({ x: 0, y: -10, width: 320, height: 4 })).toEqual({
      left: 0,
      width: 320,
      height: 0,
    });
  });
});
