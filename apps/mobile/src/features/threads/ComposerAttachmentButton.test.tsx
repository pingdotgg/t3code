import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: {
    OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  },
  View: (props: {
    readonly children?: ReactNode;
    readonly accessible?: boolean;
    readonly importantForAccessibility?: string;
    readonly className?: string;
    readonly style?: Record<string, unknown>;
  }) => (
    <div
      data-accessible={props.accessible !== undefined ? String(props.accessible) : undefined}
      data-important={props.importantForAccessibility}
      data-class={props.className}
      data-style={props.style ? JSON.stringify(props.style) : undefined}
    >
      {props.children}
    </div>
  ),
  Pressable: (props: {
    readonly children?: ReactNode;
    readonly accessibilityLabel?: string;
    readonly accessibilityRole?: string;
    readonly className?: string;
    readonly style?: Record<string, unknown>;
  }) => (
    <button
      type="button"
      data-label={props.accessibilityLabel}
      data-role={props.accessibilityRole}
      data-class={props.className}
      data-style={props.style ? JSON.stringify(props.style) : undefined}
    >
      {props.children}
    </button>
  ),
}));

vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    readonly children?: ReactNode;
    readonly accessibilityLabel?: string;
    readonly className?: string;
  }) => (
    <div data-menu-label={props.accessibilityLabel} data-menu-class={props.className}>
      {props.children}
    </div>
  ),
}));

vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, buttonSize: 48 }),
}));

vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { readonly name: string; readonly size: number }) => (
    <span data-symbol={props.name} data-size={String(props.size)} />
  ),
}));

import { ComposerAttachmentTrigger } from "./ComposerAttachmentTrigger";

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("uses a non-accessible View with explicit 48dp style inside Menu on Android and preserves the Pressable trigger on iOS", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const isAndroid = process.env.T3_MOBILE_TEST_PLATFORM === "android";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <ComposerAttachmentTrigger
        supportsFiles
        onTakePhoto={async () => null}
        onPickMedia={async () => {}}
        onPickFiles={async () => {}}
      />,
    ),
  );

  const menu = container.querySelector('[data-menu-label="Add attachment"]');
  expect(menu).not.toBeNull();
  if (isAndroid) {
    expect(menu?.querySelector("button")).toBeNull();
    const visual = menu?.firstElementChild as HTMLElement | null;
    expect(visual?.getAttribute("data-accessible")).toBe("false");
    expect(visual?.getAttribute("data-important")).toBe("no-hide-descendants");
    expect(JSON.parse(visual?.getAttribute("data-style") ?? "{}")).toEqual({
      width: 48,
      height: 48,
    });
  } else {
    const button = menu?.querySelector("button");
    expect(button?.getAttribute("data-label")).toBe("Add attachment");
    expect(button?.getAttribute("data-class")).toContain("size-[44px]");
    expect(button?.getAttribute("data-style")).toBeNull();
  }
});

it("applies explicit 48dp style to the direct Pressable fallback on Android", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const isAndroid = process.env.T3_MOBILE_TEST_PLATFORM === "android";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <ComposerAttachmentTrigger
        disabled
        supportsFiles={false}
        onTakePhoto={async () => null}
        onPickMedia={async () => {}}
        onPickFiles={async () => {}}
      />,
    ),
  );

  const button = container.querySelector("button");
  expect(button?.getAttribute("data-label")).toBe("Add attachment");
  if (isAndroid) {
    expect(JSON.parse(button?.getAttribute("data-style") ?? "{}")).toEqual({
      width: 48,
      height: 48,
    });
  } else {
    expect(button?.getAttribute("data-class")).toContain("size-[44px]");
    expect(button?.getAttribute("data-style")).toBeNull();
  }
});
