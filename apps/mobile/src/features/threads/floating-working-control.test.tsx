import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

type PressableProps = { accessibilityLabel?: string; children?: ReactNode };

vi.mock("gt-react-native", async (importOriginal) => {
  const { gtFallback } = await importOriginal<typeof import("gt-react-native")>();
  return {
    useGT: () => (text: string, variables?: Record<string, unknown>) =>
      gtFallback(text, { ...variables, $locale: "en" }),
  };
});
vi.mock("react-native", () => ({
  Pressable: ({ accessibilityLabel, children }: PressableProps) => (
    <button type="button" aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock("react-native-reanimated", () => {
  const transition = {
    duration: () => transition,
    delay: () => transition,
    reduceMotion: () => transition,
  };
  return {
    default: {
      View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
      createAnimatedComponent:
        () =>
        ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    },
    Easing: { out: () => undefined, cubic: undefined },
    FadeIn: transition,
    FadeOut: transition,
    ReduceMotion: { System: "system" },
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    useSharedValue: (value: unknown) => ({ value, set: () => undefined }),
    withTiming: (value: unknown) => value,
  };
});
vi.mock("expo-glass-effect", () => ({ GlassContainer: () => null, GlassView: () => null }));
vi.mock("uniwind", () => ({ withUniwind: (component: unknown) => component }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../browser/browser-preview-button", () => ({ BrowserPreviewButton: () => null }));
vi.mock("../devices/device-preview-button", () => ({ DevicePreviewButton: () => null }));
vi.mock("./thread-work-log", () => ({ ShimmeringWorkContent: () => null }));

import { FloatingWorkingControl } from "./floating-working-control";

async function queueLabel(queuedCount: number) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <FloatingWorkingControl
        colorScheme="light"
        status={null}
        devicePreview={null}
        browserPreview={null}
        showScrollToEnd={false}
        onScrollToEnd={() => undefined}
        agents={null}
        onOpenAgents={() => undefined}
        queuedCount={queuedCount}
        onOpenQueue={() => undefined}
      />,
    );
  });
  const label = container.querySelector("button")?.getAttribute("aria-label");
  await act(async () => root.unmount());
  return label;
}

describe("FloatingWorkingControl", () => {
  it("announces the queued message count in the right number", async () => {
    expect(await queueLabel(1)).toBe("Open queue, 1 message");
    expect(await queueLabel(2)).toBe("Open queue, 2 messages");
  });
});
