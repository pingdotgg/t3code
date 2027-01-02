import type * as Html from "effect/ui/html/Html";

// Draws `lucide` icon nodes (`import { Folder } from "lucide"`), the framework-free package that
// shares apps/web's lucide-react data. Import icons by name so only the used ones are bundled.

/** Lucide's icon-node shape: `[tag, attributes]` pairs inside a 24x24 viewBox. */
export type LucideIconNode = ReadonlyArray<
  readonly [string, Readonly<Record<string, string | number | undefined>>]
>;

// Literal classes, so Tailwind sees them in source.
const SIZE_CLASSES: Readonly<Record<number, string>> = {
  10: "size-2.5",
  11: "size-[11px]",
  12: "size-3",
  13: "size-[13px]",
  14: "size-3.5",
  15: "size-[15px]",
  16: "size-4",
  18: "size-4.5",
  20: "size-5",
  24: "size-6",
};

/** apps/web draws lucide's default 2px stroke at 1.75 (`svg.lucide[stroke-width="2"]` in its index.css). */
export const LUCIDE_STROKE_WIDTH = 1.75;

const attrsOf = (attrs: Readonly<Record<string, string | number | undefined>>) =>
  Object.fromEntries(
    Object.entries(attrs)
      .filter(([name, value]) => name !== "key" && value !== undefined)
      .map(([name, value]) => [name, String(value)]),
  );

// Html's vocabulary has no SVG tags; `h.el` builds them, and the DOM host creates SVG-namespace
// elements for svg/path/circle/... by name.
const SHAPES = new Set(["path", "circle", "ellipse", "line", "polygon", "polyline", "rect", "g"]);

/**
 * An inline SVG icon in `currentColor`. Without `label` it is decorative (`aria-hidden`); with
 * one it is an image named by it. It's an `h.el` builder, so it takes `.attr("class", ...)`.
 */
export const LucideIcon = <M>(
  h: Html.H<M>,
  node: LucideIconNode,
  options: {
    readonly size?: number | undefined;
    readonly strokeWidth?: number | undefined;
    readonly label?: string | undefined;
  } = {},
) =>
  h
    .el("svg")
    .attr("data-slot", "lucide-icon")
    .attrs({
      xmlns: "http://www.w3.org/2000/svg",
      width: String(options.size ?? 16),
      height: String(options.size ?? 16),
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": String(options.strokeWidth ?? LUCIDE_STROKE_WIDTH),
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    })
    .attr("aria-hidden", options.label === undefined ? "true" : undefined)
    .attr("role", options.label === undefined ? undefined : "img")
    .attr("aria-label", options.label)
    // An explicit `size` is a class too: controls size unsized svgs (`[&_svg:not([class*='size-'])]`),
    // which would override the width/height attributes, as apps/web's `className="size-3"` does.
    .attr("class", `pointer-events-none shrink-0 ${SIZE_CLASSES[options.size ?? 0] ?? ""}`.trim())
    .children(
      node.map(([tag, attrs], index) =>
        h
          .el(SHAPES.has(tag) ? tag : "path")
          .key(String(index))
          .attrs(attrsOf(attrs)),
      ),
    );

/** The node as a CSS mask `url(...)`, for icons drawn as a masked `currentColor` box. */
const maskUrls = new WeakMap<LucideIconNode, Map<number, string>>();

export const lucideMaskUrl = (node: LucideIconNode, strokeWidth = LUCIDE_STROKE_WIDTH): string => {
  let byWidth = maskUrls.get(node);
  if (byWidth === undefined) maskUrls.set(node, (byWidth = new Map()));
  const cached = byWidth.get(strokeWidth);
  if (cached !== undefined) return cached;
  const escape = (value: string) =>
    value.replaceAll("&", "&amp;").replaceAll("'", "&apos;").replaceAll("<", "&lt;");
  const body = node
    .map(
      ([tag, attrs]) =>
        `<${tag} ${Object.entries(attrsOf(attrs))
          .map(([name, value]) => `${name}='${escape(value)}'`)
          .join(" ")}/>`,
    )
    .join("");
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='${strokeWidth}' stroke-linecap='round' stroke-linejoin='round'>${body}</svg>`;
  const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  byWidth.set(strokeWidth, url);
  return url;
};
