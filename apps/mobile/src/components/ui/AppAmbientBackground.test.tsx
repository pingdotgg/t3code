import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useHasAmbientBackdrop } from "./AmbientSurfaceContext";
import { AppAmbientBackground, AppAmbientSurface } from "./AppAmbientBackground";

const appearanceState = vi.hoisted(() => ({
  themeAppearance: "dark" as "dark" | "light",
  themeId: "t3-code" as "t3-code" | "ocean",
  themeVariables: {
    "--color-screen": "#090714",
    "--color-drawer": "#0c0919",
    "--color-thread-canvas": "#0a0816",
    "--color-sheet-solid": "#0b0818",
    "--color-focus": "#38bdf8",
  },
}));

vi.mock("react-native", () => ({
  StyleSheet: {
    absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  },
  View: (props: {
    children?: ReactNode;
    pointerEvents?: string;
    accessibilityElementsHidden?: boolean;
    importantForAccessibility?: string;
    style?: CSSProperties | ReadonlyArray<CSSProperties | undefined>;
  }) => {
    const mergedStyle = Array.isArray(props.style)
      ? Object.assign({}, ...props.style)
      : props.style;
    return (
      <div
        data-pointer-events={props.pointerEvents}
        data-a11y-hidden={
          props.accessibilityElementsHidden === undefined
            ? undefined
            : String(props.accessibilityElementsHidden)
        }
        data-important-for-a11y={props.importantForAccessibility}
        style={mergedStyle}
      >
        {props.children}
      </div>
    );
  },
}));

vi.mock("react-native-svg", () => ({
  default: ({ children }: { children?: ReactNode }) => <svg>{children}</svg>,
  Defs: ({ children }: { children?: ReactNode }) => <defs>{children}</defs>,
  LinearGradient: ({ children, id }: { children?: ReactNode; id: string }) => (
    <linearGradient id={id}>{children}</linearGradient>
  ),
  RadialGradient: ({ children, id }: { children?: ReactNode; id: string }) => (
    <radialGradient id={id}>{children}</radialGradient>
  ),
  Rect: ({ fill }: { fill: string }) => <rect fill={fill} />,
  Stop: ({ stopColor, stopOpacity }: { stopColor: string; stopOpacity?: number }) => (
    <stop stopColor={stopColor} stopOpacity={stopOpacity} />
  ),
}));

vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => appearanceState,
}));

function renderTree() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  return {
    container,
    render: (node: ReactNode) => act(() => root.render(node)),
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

function AmbientProbe() {
  const active = useHasAmbientBackdrop();
  return <span data-ambient={String(active)} />;
}

describe("AppAmbientBackground", () => {
  it("renders non-interactive silk dark gradients with sanitized SVG IDs and no 8-digit hex stops", () => {
    appearanceState.themeAppearance = "dark";
    appearanceState.themeId = "t3-code";

    using screen = renderTree();
    screen.render(<AppAmbientBackground />);

    const backdrop = screen.container.firstElementChild as HTMLElement;
    expect(backdrop.dataset.pointerEvents).toBe("none");
    expect(backdrop.dataset.a11yHidden).toBe("true");
    expect(backdrop.dataset.importantForA11y).toBe("no-hide-descendants");
    expect(backdrop.style.backgroundColor).toBe("rgb(9, 7, 20)");

    const svg = backdrop.querySelector("svg");
    expect(svg).not.toBeNull();
    const gradientIds = Array.from(svg?.querySelectorAll("[id]") ?? [], (node) => node.id);
    expect(gradientIds).toHaveLength(4);
    for (const id of gradientIds) {
      expect(id).toMatch(/^app-bg-[a-zA-Z0-9_-]+$/);
    }

    const fills = Array.from(svg?.querySelectorAll("rect") ?? [], (rect) =>
      rect.getAttribute("fill"),
    );
    expect(fills).toEqual(gradientIds.map((id) => `url(#${id})`));

    const stops = Array.from(svg?.querySelectorAll("stop") ?? []);
    expect(stops.length).toBeGreaterThanOrEqual(7);
    for (const stop of stops) {
      const color = stop.getAttribute("stop-color") ?? "";
      expect(color).not.toMatch(/^#[0-9a-fA-F]{8}$/);
    }
  });

  it.each([
    {
      surface: "screen" as const,
      expectedRgb: "rgb(9, 7, 20)",
      expectedAccent: "#3eadd5",
    },
    {
      surface: "drawer" as const,
      expectedRgb: "rgb(12, 9, 25)",
      expectedAccent: "#343c92",
    },
    {
      surface: "canvas" as const,
      expectedRgb: "rgb(10, 8, 22)",
      expectedAccent: "#3eadd5",
    },
    {
      surface: "sheet" as const,
      expectedRgb: "rgb(11, 8, 24)",
      expectedAccent: "#3eadd5",
    },
  ])(
    "uses the matching surface token and palette for $surface",
    ({ surface, expectedRgb, expectedAccent }) => {
      appearanceState.themeAppearance = "dark";
      appearanceState.themeId = "t3-code";

      using screen = renderTree();
      screen.render(<AppAmbientBackground surface={surface} />);

      const backdrop = screen.container.firstElementChild as HTMLElement;
      expect(backdrop.style.backgroundColor).toBe(expectedRgb);
      const stopColors = Array.from(backdrop.querySelectorAll("stop"), (stop) =>
        stop.getAttribute("stop-color"),
      );
      expect(stopColors).toContain(expectedAccent);
    },
  );

  it("renders a subtle focus radial glow for custom dark themes", () => {
    appearanceState.themeAppearance = "dark";
    appearanceState.themeId = "ocean";

    using screen = renderTree();
    screen.render(<AppAmbientBackground />);

    const svg = screen.container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.querySelectorAll("linearGradient")).toHaveLength(0);
    expect(svg?.querySelectorAll("radialGradient")).toHaveLength(1);
    const stops = Array.from(svg?.querySelectorAll("stop") ?? []);
    expect(stops.map((stop) => stop.getAttribute("stop-color"))).toEqual(["#38bdf8", "#38bdf8"]);
    expect(stops.map((stop) => stop.getAttribute("stop-opacity"))).toEqual(["0.11", "0"]);
  });

  it("omits the SVG entirely in light mode", () => {
    appearanceState.themeAppearance = "light";
    appearanceState.themeId = "t3-code";

    using screen = renderTree();
    screen.render(<AppAmbientBackground surface="drawer" />);

    const backdrop = screen.container.firstElementChild as HTMLElement;
    expect(backdrop.style.backgroundColor).toBe("rgb(12, 9, 25)");
    expect(backdrop.querySelector("svg")).toBeNull();
  });

  it("exposes ambient backdrop context only in dark mode", () => {
    using screen = renderTree();

    appearanceState.themeAppearance = "dark";
    appearanceState.themeId = "t3-code";
    screen.render(
      <AppAmbientSurface>
        <AmbientProbe />
      </AppAmbientSurface>,
    );
    expect(screen.container.querySelector("[data-ambient]")?.getAttribute("data-ambient")).toBe(
      "true",
    );

    appearanceState.themeAppearance = "light";
    screen.render(
      <AppAmbientSurface>
        <AmbientProbe />
      </AppAmbientSurface>,
    );
    expect(screen.container.querySelector("[data-ambient]")?.getAttribute("data-ambient")).toBe(
      "false",
    );
  });
});
