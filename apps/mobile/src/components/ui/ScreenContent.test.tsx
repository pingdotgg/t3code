import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

let platformOS: "android" | "ios" = "android";
let roundedCorners = true;

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return platformOS;
    },
  },
  View: (props: { readonly children?: ReactNode; readonly className?: string }) => (
    <div data-class={props.className}>{props.children}</div>
  ),
}));

vi.mock("../../features/layout/adaptive-workspace-context", () => ({
  useAdaptiveWorkspaceLayout: () => ({ layout: { usesSplitView: false } }),
}));

vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAndroidRoundedScreenCorners: () => platformOS === "android" && roundedCorners,
}));

import { ScreenContent } from "./ScreenContent";

afterEach(() => {
  platformOS = "android";
  roundedCorners = true;
});

function renderContent() {
  return renderToStaticMarkup(
    <ScreenContent surface="canvas">
      <span>Body</span>
    </ScreenContent>,
  );
}

describe("ScreenContent", () => {
  it("applies top rounding on Android when rounded screen corners are enabled", () => {
    platformOS = "android";
    roundedCorners = true;

    expect(renderContent()).toContain(
      'data-class="overflow-hidden rounded-t-[28px] bg-thread-canvas"',
    );
  });

  it("omits top rounding on Android when rounded screen corners are disabled", () => {
    platformOS = "android";
    roundedCorners = false;

    const markup = renderContent();
    expect(markup).toContain('data-class="overflow-hidden bg-thread-canvas"');
    expect(markup).not.toContain("rounded-t-");
  });

  it("passes children through on iOS without the Android card wrapper", () => {
    platformOS = "ios";
    roundedCorners = true;

    expect(renderContent()).toBe("<span>Body</span>");
  });
});
