import { SURFACE_STYLES } from "@t3tools/contracts";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import type { ReactNode } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { applyThemePalette, getThemeModes, type ThemeAppearance } from "../themePalette";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Kbd } from "./ui/kbd";
import { Text } from "./ui/text";

const TEXT = 4.5;
const HINT = 3;

const MODES = ["light", "dark", "black-chrome"] as const;
type Mode = (typeof MODES)[number];

const THEMES = [
  { id: "", modes: MODES },
  ...BUILT_IN_THEMES.map((theme) => ({
    id: theme.id,
    modes: MODES.filter((mode) => getThemeModes(theme).includes(appearanceOf(mode))),
  })),
];

const CONTEXTS: Record<string, { className: string; sidebar?: true }> = {
  canvas: { className: "bg-background" },
  card: { className: "surface-card rounded-card" },
  popover: { className: "surface-popover" },
  sidebar: { className: "bg-sidebar", sidebar: true },
};

function appearanceOf(mode: Mode): ThemeAppearance {
  return mode === "dark" ? "dark" : "light";
}

function Probe(props: { name: string; min: number; children: ReactNode }) {
  return (
    <span data-probe={props.name} data-min={props.min} className="inline-flex">
      {props.children}
    </span>
  );
}

function Samples() {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Probe name="strong text" min={TEXT}>
        <Text tone="strong">Strong</Text>
      </Probe>
      <Probe name="text" min={TEXT}>
        <Text>Default</Text>
      </Probe>
      <Probe name="muted text" min={TEXT}>
        <Text tone="muted">Muted</Text>
      </Probe>
      <Probe name="dim text" min={HINT}>
        <Text tone="dim">Dim</Text>
      </Probe>
      <Probe name="primary text" min={TEXT}>
        <span className="text-body text-primary">Primary</span>
      </Probe>
      <Probe name="destructive text" min={TEXT}>
        <Text tone="destructive">Destructive</Text>
      </Probe>
      <Probe name="primary button" min={TEXT}>
        <Button>Primary</Button>
      </Probe>
      <Probe name="secondary button" min={TEXT}>
        <Button variant="secondary">Secondary</Button>
      </Probe>
      <Probe name="destructive button" min={TEXT}>
        <Button variant="destructive">Delete</Button>
      </Probe>
      <Probe name="destructive-outline button" min={TEXT}>
        <Button variant="destructive-outline">Remove</Button>
      </Probe>
      <Probe name="ghost button" min={TEXT}>
        <Button variant="ghost">Ghost</Button>
      </Probe>
      <Probe name="pill button" min={TEXT}>
        <Button variant="pill">Pill</Button>
      </Probe>
      {(["secondary", "outline", "success", "warning", "error", "info", "merged"] as const).map(
        (variant) => (
          <Probe key={variant} name={`${variant} badge`} min={TEXT}>
            <Badge variant={variant}>{variant}</Badge>
          </Probe>
        ),
      )}
      <Probe name="key hint" min={HINT}>
        <Kbd>K</Kbd>
      </Probe>
    </div>
  );
}

function Matrix() {
  return (
    <div
      data-contrast-host=""
      className="no-transitions flex w-[1200px] flex-col gap-2 bg-background p-2"
    >
      {Object.entries(CONTEXTS).map(([name, context]) => (
        <div
          key={name}
          data-context={name}
          data-app-sidebar={context.sidebar ? "" : undefined}
          data-chrome-scope={context.sidebar ? "" : undefined}
          className={`${context.className} p-3`}
        >
          <Samples />
        </div>
      ))}
    </div>
  );
}

function luminance(rgb: ArrayLike<number>): number {
  const channel = (value = 0) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

function contrast(text: ArrayLike<number>, background: ArrayLike<number>): number {
  const alpha = text[3] ?? 1;
  const over = [0, 1, 2].map(
    (channel) => (text[channel] ?? 0) * alpha + (background[channel] ?? 0) * (1 - alpha),
  );
  const [high = 0, low = 0] = [luminance(over), luminance(background)].toSorted((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

function sRgb(paint: OffscreenCanvasRenderingContext2D, color: string): number[] {
  paint.clearRect(0, 0, 1, 1);
  paint.fillStyle = color;
  paint.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, a = 0] = paint.getImageData(0, 0, 1, 1).data;
  return [r, g, b, a / 255];
}

async function pixels(host: HTMLElement): Promise<ImageData> {
  const shot = await page.screenshot({ element: host, save: false });
  const bitmap = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${shot}`)).blob(),
  );
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const paint = canvas.getContext("2d")!;
  paint.drawImage(bitmap, 0, 0);
  return paint.getImageData(0, 0, bitmap.width, bitmap.height);
}

function labelOf(probe: Element): Text {
  const walker = document.createTreeWalker(probe, NodeFilter.SHOW_TEXT, (node) =>
    node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
  );
  return walker.nextNode() as Text;
}

/** The lowest ratio between each label's computed color and the pixels painted behind it. */
async function measure(host: HTMLElement) {
  const paint = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })!;
  const probes = Array.from(host.querySelectorAll<HTMLElement>("[data-probe]"), (probe) => {
    const label = labelOf(probe);
    const range = document.createRange();
    range.selectNodeContents(label);
    return {
      name: `${probe.closest<HTMLElement>("[data-context]")?.dataset.context} ${probe.dataset.probe}`,
      min: Number(probe.dataset.min),
      color: sRgb(paint, getComputedStyle(label.parentElement!).color),
      box: range.getBoundingClientRect(),
    };
  });

  host.dataset.hideLabels = "";
  using _labels = { [Symbol.dispose]: () => delete host.dataset.hideLabels };
  const image = await pixels(host);
  const origin = host.getBoundingClientRect();
  const scale = image.width / origin.width;

  return probes.map(({ name, min, color, box }) => {
    let ratio = Infinity;
    const top = Math.ceil((box.top - origin.top + box.height * 0.2) * scale);
    const bottom = Math.floor((box.bottom - origin.top - box.height * 0.2) * scale);
    const left = Math.ceil((box.left - origin.left) * scale);
    const right = Math.floor((box.right - origin.left) * scale);
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const offset = (y * image.width + x) * 4;
        ratio = Math.min(ratio, contrast(color, image.data.subarray(offset, offset + 3)));
      }
    }
    return { name, min, ratio };
  });
}

function applyAppearance(theme: string, surfaceStyle: string, mode: Mode) {
  const root = document.documentElement;
  applyThemePalette(theme || "light", appearanceOf(mode));
  root.classList.toggle("dark", mode === "dark");
  root.classList.toggle("black-chrome", mode === "black-chrome");
  root.dataset.surfaceStyle = surfaceStyle;
}

it.each(THEMES)(
  "keeps labels readable on every surface style in theme $id",
  async ({ id, modes }) => {
    using _appearance = {
      [Symbol.dispose]: () => {
        applyAppearance("", "gradient-rim", "light");
        delete document.documentElement.dataset.surfaceStyle;
      },
    };
    const hideLabels = document.createElement("style");
    hideLabels.textContent =
      "[data-contrast-host][data-hide-labels] * { color: transparent !important; }";
    document.head.append(hideLabels);
    using _style = { [Symbol.dispose]: () => hideLabels.remove() };
    await page.viewport(1280, 1000);
    await using screen = await render(<Matrix />);
    const host = screen.container.querySelector<HTMLElement>("[data-contrast-host]")!;

    const failures: string[] = [];
    for (const surfaceStyle of SURFACE_STYLES) {
      for (const mode of modes) {
        applyAppearance(id, surfaceStyle, mode);
        for (const { name, min, ratio } of await measure(host)) {
          if (ratio < min) {
            failures.push(`${surfaceStyle} ${mode} ${name}: ${ratio.toFixed(2)} < ${min}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  },
);
