import type * as Html from "effect/ui/html/Html";

import { fileTypeIconStyle, LUCIDE_STROKE_WIDTH } from "../../ui/index.ts";

const maskCache = new Map<string, string>();

function maskUrl(paths: ReadonlyArray<string>): string {
  const key = paths.join("|");
  const cached = maskCache.get(key);
  if (cached) return cached;
  const markup = paths.map((d) => `<path d='${d}'/>`).join("");
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='${LUCIDE_STROKE_WIDTH}' stroke-linecap='round' stroke-linejoin='round'>${markup}</svg>`;
  const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  maskCache.set(key, url);
  return url;
}

function icon<M>(h: Html.H<M>, paths: ReadonlyArray<string>, size: number, extraClass = "") {
  const url = maskUrl(paths);
  return h.span
    .attr("aria-hidden", "true")
    .attr(
      "style",
      `width:${size}px;height:${size}px;background-color:currentColor;mask-image:${url};-webkit-mask-image:${url};mask-repeat:no-repeat;-webkit-mask-repeat:no-repeat;mask-size:contain;-webkit-mask-size:contain;mask-position:center;-webkit-mask-position:center`,
    )
    .class("inline-block shrink-0", extraClass);
}

const ROUNDED_SQUARE = "M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z";

/** Lucide icons (ISC license) the right panel uses beyond the shared set. */
export const PanelIcons = {
  globe: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      [
        "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z",
        "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20",
        "M2 12h20",
      ],
      size,
    ),
  arrowRight: <M>(h: Html.H<M>, size = 14) => icon(h, ["M5 12h14", "m12 5 7 7-7 7"], size),
  smartphone: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      ["M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z", "M12 18h.01"],
      size,
    ),
  ellipsis: <M>(h: Html.H<M>, size = 14) =>
    icon(h, ["M12 12h.01", "M19 12h.01", "M5 12h.01"], size),
  radioTower: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      [
        "M4.9 16.1C1 12.2 1 5.8 4.9 1.9",
        "M7.8 4.7a6.14 6.14 0 0 0-.8 7.5",
        "M12 9a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z",
        "M16.2 4.8c2 2 2.26 5.11.8 7.47",
        "M19.1 1.9a9.96 9.96 0 0 1 0 14.1",
        "M9.5 18h5",
        "m8 22 4-11 4 11",
      ],
      size,
    ),
  rotate: <M>(h: Html.H<M>, size = 14) =>
    icon(h, ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"], size),
  pictureInPicture: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      ["M2 10V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v4", "M2 14v4a2 2 0 0 0 2 2h6", "M14 14h8v6h-8z"],
      size,
    ),
  files: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      [
        "M20 7h-3a2 2 0 0 1-2-2V2",
        "M9 18a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h7l4 4v10a2 2 0 0 1-2 2Z",
        "M3 7.6v12.8A1.6 1.6 0 0 0 4.6 22h9.8",
      ],
      size,
    ),
  file: <M>(h: Html.H<M>, size = 14, extraClass = "") =>
    icon(
      h,
      ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4"],
      size,
      extraClass,
    ),
  folder: <M>(h: Html.H<M>, size = 14, extraClass = "") =>
    icon(
      h,
      [
        "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
      ],
      size,
      extraClass,
    ),
  folderOpen: <M>(h: Html.H<M>, size = 14, extraClass = "") =>
    icon(
      h,
      [
        "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2",
      ],
      size,
      extraClass,
    ),
  chevronsUpDown: <M>(h: Html.H<M>, size = 14) => icon(h, ["m7 15 5 5 5-5", "m7 9 5-5 5 5"], size),
  chevronsDownUp: <M>(h: Html.H<M>, size = 14) => icon(h, ["m7 20 5-5 5 5", "m7 4 5 5 5-5"], size),
  copy: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      [
        "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z",
        "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
      ],
      size,
    ),
  textWrap: <M>(h: Html.H<M>, size = 14) =>
    icon(h, ["m16 16-3 3 3 3", "M3 12h14.5a1 1 0 0 1 0 7H13", "M3 19h6", "M3 5h18"], size),
  pilcrow: <M>(h: Html.H<M>, size = 14) =>
    icon(h, ["M13 4v16", "M17 4v16", "M19 4H9.5a4.5 4.5 0 0 0 0 9H13"], size),
  flaskOff: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      [
        "M10 2v2.343",
        "M14 2v6.343",
        "m2 2 20 20",
        "M20 20a2 2 0 0 1-2 2H6a2 2 0 0 1-1.755-2.96l5.227-9.563",
        "M6.453 15H15",
        "M8.5 2h7",
      ],
      size,
    ),
  folderTree: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      [
        "M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
        "M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
        "M3 5a2 2 0 0 0 2 2h3",
        "M3 3v13a2 2 0 0 0 2 2h3",
      ],
      size,
    ),
  rows: <M>(h: Html.H<M>, size = 14) => icon(h, [ROUNDED_SQUARE, "M21 9H3", "M21 15H3"], size),
  columns: <M>(h: Html.H<M>, size = 14) => icon(h, [ROUNDED_SQUARE, "M12 3v18"], size),
  messagePlus: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z", "M12 7v6", "M9 10h6"],
      size,
    ),
  eye: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      [
        "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0",
        "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
      ],
      size,
    ),
  code: <M>(h: Html.H<M>, size = 14) => icon(h, ["m16 18 6-6-6-6", "m8 6-6 6 6 6"], size),
  externalLink: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
      size,
    ),
  maximize: <M>(h: Html.H<M>, size = 14) =>
    icon(h, ["M15 3h6v6", "m21 3-7 7", "m3 21 7-7", "M9 21H3v-6"], size),
  minimize: <M>(h: Html.H<M>, size = 14) =>
    icon(h, ["m14 10 7-7", "M20 10h-6V4", "m3 21 7-7", "M4 14h6v6"], size),
  splitHorizontal: <M>(h: Html.H<M>, size = 14) => icon(h, [ROUNDED_SQUARE, "M12 3v18"], size),
  eraser: <M>(h: Html.H<M>, size = 14) =>
    icon(
      h,
      [
        "m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21",
        "M22 21H7",
        "m5 11 9 9",
      ],
      size,
    ),
};

/** Pierre's file-type icon for a path, coloured like the tree in apps/web. */
export const FileTypeIcon = <M>(h: Html.H<M>, path: string, size = 14) => {
  const style = fileTypeIconStyle(path, size);
  if (style === null) return PanelIcons.file(h, size, "text-muted-foreground");
  return h.span.attr("aria-hidden", "true").attr("style", style).class("inline-block shrink-0");
};
