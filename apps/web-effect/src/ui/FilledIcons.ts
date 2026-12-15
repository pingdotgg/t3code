import type { Html } from "effect/ui/html";

// apps/web's FilledGlyphIcon set in Icons.tsx: a filled Lucide silhouette with a glyph cut out of
// it and accent strokes drawn on top. Each is a self-contained SVG drawn as a masked currentColor
// box, so its mask id never meets another icon's in the page.

interface FilledShape {
  readonly shape: string;
  readonly glyph?: string;
  readonly accent?: string;
}

const DISC = "<circle cx='12' cy='12' r='10'/>";

const SHAPES = {
  circleCheck: { shape: DISC, glyph: "m7.5 12 3 3 6-6" },
  circleAlert: { shape: DISC, glyph: "M12 7v5.5M12 16.5h.01" },
  circleHelp: { shape: DISC, glyph: "M9.1 9a3 3 0 0 1 5.82 1c0 2-2.91 3-2.91 3M12 17h.01" },
  shieldAlert: {
    shape:
      "<path d='M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z'/>",
    glyph: "M12 8v4M12 16h.01",
  },
  userAlert: {
    shape: "<circle cx='10' cy='8' r='4'/><path d='M2 21a8 8 0 0 1 12-6.9V21z'/>",
    accent: "M20 13v4.5M20 21h.01",
  },
  user: { shape: "<circle cx='12' cy='8' r='4'/><path d='M4 21a8 8 0 0 1 16 0z'/>" },
  alarmClock: {
    shape: "<circle cx='12' cy='13' r='8'/>",
    glyph: "M12 9.5V13l2.25 2",
    accent: "M5 3 2 6m20 0-3-3",
  },
} satisfies Record<string, FilledShape>;

export type FilledIconName = keyof typeof SHAPES;

const urls = new Map<FilledIconName, string>();

const maskUrl = (name: FilledIconName) => {
  const cached = urls.get(name);
  if (cached !== undefined) return cached;
  const { shape, glyph, accent }: FilledShape = SHAPES[name];
  const stroke = "stroke-linecap='round' stroke-linejoin='round'";
  // A filled shape reads heavier than an outline, so it draws a notch smaller.
  const svg = [
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'>",
    "<mask id='m'><rect width='24' height='24' fill='white'/>",
    glyph === undefined
      ? ""
      : `<path d='${glyph}' fill='none' stroke='black' stroke-width='2.5' ${stroke}/>`,
    "</mask>",
    `<g transform='translate(1.5 1.5) scale(0.875)' fill='black' stroke='black' stroke-width='2' ${stroke}>`,
    `<g mask='url(#m)'>${shape}</g>`,
    accent === undefined ? "" : `<path d='${accent}' fill='none'/>`,
    "</g></svg>",
  ].join("");
  const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  urls.set(name, url);
  return url;
};

/** A decorative filled icon in `currentColor`, `size` px square. */
export const FilledIcon = <M>(h: Html.H<M>, name: FilledIconName, size = 16, extraClass = "") => {
  const url = maskUrl(name);
  return (
    h.span
      .attr("aria-hidden", "true")
      .attr("data-slot", "filled-icon")
      .attr(
        "style",
        [
          `width:${size}px`,
          `height:${size}px`,
          "background-color:currentColor",
          `mask-image:${url}`,
          `-webkit-mask-image:${url}`,
          "mask-size:contain",
          "-webkit-mask-size:contain",
          "mask-repeat:no-repeat",
          "-webkit-mask-repeat:no-repeat",
        ].join(";"),
      )
      // A forced background would paint the whole box; currentColor still follows forced colors.
      .class("pointer-events-none inline-block shrink-0 forced-color-adjust-none", extraClass)
  );
};
