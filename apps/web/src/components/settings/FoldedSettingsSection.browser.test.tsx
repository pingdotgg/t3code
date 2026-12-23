import { SURFACE_STYLES } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsGroup } from "./SettingsGroup";

const state = vi.hoisted(() => ({
  searchTargetId: null as string | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.searchTargetId,
    ),
}));

function setSearchTarget(id: string | null) {
  state.searchTargetId = id;
  for (const listener of state.listeners) listener();
}

describe("FoldedSettingsSection", () => {
  it("reopens on a repeat jump after the user folded it", async () => {
    setSearchTarget(null);
    await using screen = await render(
      <FoldedSettingsSection id="advanced" title="Advanced">
        <div>Folded body</div>
      </FoldedSettingsSection>,
    );
    const trigger = screen.getByRole("button", { name: "Advanced" });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");

    await act(() => setSearchTarget("advanced"));
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
    await act(() => setSearchTarget(null));

    await trigger.click();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");

    await act(() => setSearchTarget("advanced"));
    await expect.element(trigger).toHaveAttribute("aria-expanded", "true");
  });
});

// A settings card must stand off the settings panel by its fill or its rim (CIELAB L*).
const CARD_MIN_LIGHTNESS_STEP = 2;

const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
type Rgba = [number, number, number, number];
const toRgba = (color: string): Rgba => {
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = color;
  probe.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, a = 0] = probe.getImageData(0, 0, 1, 1).data;
  return [r, g, b, a / 255];
};
const over = ([r, g, b, a]: Rgba, under: Rgba): Rgba => [
  r * a + under[0] * (1 - a),
  g * a + under[1] * (1 - a),
  b * a + under[2] * (1 - a),
  1,
];
const COLOR = /(?:rgba?|oklch|oklab|color|hsla?)\([^()]*\)|#[0-9a-f]{3,8}\b/gi;
const average = (colors: Rgba[]): Rgba =>
  colors
    .reduce<Rgba>(
      (sum, c) => [sum[0] + c[0], sum[1] + c[1], sum[2] + c[2], sum[3] + c[3]],
      [0, 0, 0, 0],
    )
    .map((v) => v / colors.length) as Rgba;
// Flattens an element's background layers (the first paints on top) over what is behind it;
// `edge` keeps only the layers that reach under a border.
const flatten = (style: CSSStyleDeclaration, behind: Rgba, edge = false): Rgba => {
  const layers =
    style.backgroundImage === "none"
      ? []
      : style.backgroundImage.split(/,(?![^()]*\))(?=\s*[a-z-]+-gradient\()/);
  const clips = style.backgroundClip.split(",").map((clip) => clip.trim());
  const painted = layers
    .filter((_, index) => !edge || (clips[index % clips.length] ?? "border-box") === "border-box")
    .map((layer) => average((layer.match(COLOR) ?? []).map(toRgba)))
    .reverse();
  return [toRgba(style.backgroundColor), ...painted].reduce(
    (under, layer) => over(layer, under),
    behind,
  );
};
// A card's rim: its border's paint, or the 1px inset ring it may carry instead.
const rimOf = (style: CSSStyleDeclaration, fill: Rgba, behind: Rgba): Rgba =>
  Number.parseFloat(style.borderTopWidth) > 0
    ? over(toRgba(style.borderTopColor), flatten(style, behind, true))
    : style.boxShadow
        .split(/,(?![^()]*\))/)
        .filter((shadow) => shadow.includes("inset"))
        .flatMap((shadow) => (shadow.match(COLOR) ?? []).map(toRgba))
        .reduce((under, ring) => over(ring, under), fill);
const lightness = ([r, g, b]: Rgba) => {
  const linear = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const y = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (y * 24389) / 27;
};

describe("settings cards", () => {
  it.each(
    SURFACE_STYLES.flatMap((style) => (["light", "dark"] as const).map((mode) => [style, mode])),
  )("stand off the settings panel in %s, %s", async (style, mode) => {
    const root = document.documentElement;
    root.dataset.surfaceStyle = style;
    root.classList.toggle("dark", mode === "dark");
    try {
      await using screen = await render(
        <div data-app-modal="" data-testid="panel" className="surface-app-panel p-6">
          <SettingsGroup data-testid="card">
            <div data-slot="settings-row">Row</div>
          </SettingsGroup>
        </div>,
      );
      const panelStyle = getComputedStyle(screen.getByTestId("panel").element());
      const cardStyle = getComputedStyle(screen.getByTestId("card").element());
      const page: Rgba = mode === "dark" ? [0, 0, 0, 1] : [255, 255, 255, 1];
      const panel = flatten(panelStyle, page);
      const fill = flatten(cardStyle, panel);
      const rim = rimOf(cardStyle, fill, panel);
      const step = Math.max(
        Math.abs(lightness(fill) - lightness(panel)),
        Math.abs(lightness(rim) - lightness(panel)),
      );
      expect(step, `card lightness step off the panel`).toBeGreaterThanOrEqual(
        CARD_MIN_LIGHTNESS_STEP,
      );
    } finally {
      delete root.dataset.surfaceStyle;
      root.classList.remove("dark");
    }
  });
});
