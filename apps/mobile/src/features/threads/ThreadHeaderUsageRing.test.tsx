import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT };
});
vi.mock("react-native", () => ({
  Pressable: ({
    children,
    accessibilityLabel,
    onPress,
    onPressIn,
    onPressOut,
  }: {
    children: ReactNode;
    accessibilityLabel: string;
    onPress: () => void;
    onPressIn?: () => void;
    onPressOut?: () => void;
  }) => (
    <button
      aria-label={accessibilityLabel}
      onClick={onPress}
      onMouseDown={onPressIn}
      onMouseUp={onPressOut}
    >
      {children}
    </button>
  ),
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: 402, height: 874 }),
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles, flatten: (style: unknown) => style },
}));
vi.mock("react-native-svg", () => ({
  default: ({ children }: { children: ReactNode }) => <svg>{children}</svg>,
  Circle: () => <circle />,
}));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({ color: "#ffffff" }) }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../lib/mobileTheme", () => ({ themeColorWithAlpha: () => "#ffffff" }));
vi.mock("../layout/route-options", () => ({ sheetRoute: () => ({}) }));
vi.mock("../usage/usageProviders", () => ({
  usageProviderKind: () => "codex",
  useQuotaColors: () => ({ codex: "#53afbf" }),
}));

import { useFeedScrollsToTop } from "../usage/usageLimitsQuickSheet.halo";
import { ThreadHeaderUsageRing } from "./ThreadHeaderUsageRing";

it("keeps usage accessible when quota arrives and becomes unavailable", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const onPress = vi.fn();
  act(() => root.render(<ThreadHeaderUsageRing percent={null} onPress={onPress} />));
  expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Usage limits");
  expect(container.textContent).toBe("–");
  act(() => container.querySelector("button")?.click());
  expect(onPress).toHaveBeenCalledOnce();

  act(() =>
    root.render(<ThreadHeaderUsageRing percent={48} windowLabel="Session" onPress={onPress} />),
  );
  expect(container.querySelector("button")?.getAttribute("aria-label")).toBe(
    "Usage limits: Session, 48% left",
  );
  expect(container.textContent).toBe("48");

  act(() => root.render(<ThreadHeaderUsageRing percent={null} onPress={onPress} />));
  expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Usage limits");
  act(() => container.querySelector("button")?.click());
  expect(onPress).toHaveBeenCalledTimes(2);
  act(() => root.unmount());
});

it("stops the chat scrolling to top from the ring's touch until the bar has handled the tap", () => {
  vi.useFakeTimers();
  function FeedScrollsToTop() {
    return <output>{String(useFeedScrollsToTop())}</output>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <>
        <ThreadHeaderUsageRing percent={null} onPress={() => {}} />
        <FeedScrollsToTop />
      </>,
    ),
  );
  const button = container.querySelector("button");
  const scrollsToTop = () => container.querySelector("output")?.textContent;
  expect(scrollsToTop()).toBe("true");

  act(() => button?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  expect(scrollsToTop()).toBe("false");
  act(() => button?.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
  act(() => vi.advanceTimersByTime(999));
  expect(scrollsToTop()).toBe("false");
  act(() => vi.advanceTimersByTime(1));
  expect(scrollsToTop()).toBe("true");

  act(() => root.unmount());
  vi.useRealTimers();
});
