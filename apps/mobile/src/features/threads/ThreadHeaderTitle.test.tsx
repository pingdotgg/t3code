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
    accessibilityHint,
    onPress,
  }: {
    children: ReactNode;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} data-hint={accessibilityHint} onClick={onPress}>
      {children}
    </button>
  ),
  View: ({
    children,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
  }) => <div aria-label={accessibilityLabel}>{children}</div>,
  StyleSheet: { create: (styles: unknown) => styles },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: ({ name }: { name: string }) => <span data-symbol={name} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../native/header-items-width", async () => {
  const { createContext } = await import("react");
  return { HeaderItemsWidthContext: createContext<number | null>(null) };
});
vi.mock("../layout/workspace-content-width", () => ({
  useWorkspaceSettledContentWidth: () => 390,
}));

import { ThreadHeaderTitle, threadHeaderTitleMaxWidth } from "./ThreadHeaderTitle";

it("renders environment in the subheader for drafts and opens the environment picker on press", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onPress = vi.fn();

  try {
    act(() =>
      root.render(
        <ThreadHeaderTitle
          title="New thread"
          environmentLabel="Zach's Mac"
          projectTitle="halo"
          branchName="main"
          isConnected
          onPress={onPress}
          accessibilityHint="Choose environment"
        />,
      ),
    );

    const button = container.querySelector("button");
    expect(button?.getAttribute("aria-label")).toBe("Choose environment, Zach's Mac, Connected");
    expect(container.textContent).toContain("New thread");
    expect(container.textContent).toContain("Zach's Mac");
    expect(container.textContent).not.toContain("halo");
    expect(container.textContent).not.toContain("main");
    expect(container.querySelector('[data-symbol="chevron.right"]')).not.toBeNull();

    act(() => button?.click());
    expect(onPress).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps project and branch in the subheader when no environment label is passed", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() =>
      root.render(
        <ThreadHeaderTitle
          title="Fix chat layout"
          projectTitle="halo"
          branchName="main"
          isConnected
        />,
      ),
    );

    expect(container.textContent).toContain("Fix chat layout");
    expect(container.textContent).toContain("halo");
    expect(container.textContent).toContain("main");
    expect(container.querySelector('[data-symbol="arrow.branch"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps a long title clear of the trailing usage ring", () => {
  // A 440pt phone: drawer button, usage ring, and menu leave about 245pt between the glass groups.
  expect(threadHeaderTitleMaxWidth(440, 164)).toBeLessThanOrEqual(245);
  expect(threadHeaderTitleMaxWidth(320, 300)).toBe(110);
});
