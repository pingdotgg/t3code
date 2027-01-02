import type * as Html from "effect/ui/html/Html";
import { LUCIDE_STROKE_WIDTH } from "../../ui/index.ts";

function maskUrl(paths: ReadonlyArray<string>): string {
  const markup = paths.map((d) => `<path d='${d}'/>`).join("");
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='${LUCIDE_STROKE_WIDTH}' stroke-linecap='round' stroke-linejoin='round'>${markup}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

function icon<Msg>(h: Html.H<Msg>, paths: ReadonlyArray<string>, size: number) {
  const url = maskUrl(paths);
  return h.span
    .attr("aria-hidden", "true")
    .attr(
      "style",
      `width:${size}px;height:${size}px;background-color:currentColor;mask-image:${url};-webkit-mask-image:${url};mask-repeat:no-repeat;-webkit-mask-repeat:no-repeat;mask-size:contain;-webkit-mask-size:contain;mask-position:center;-webkit-mask-position:center`,
    )
    .class("inline-block shrink-0");
}

export const ThreadIcons = {
  copy: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M8 8h12v12H8z", "M4 16V6a2 2 0 0 1 2-2h10"], size),
  gitFork: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(
      h,
      [
        "M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
        "M18 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
        "M12 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
        "M18 9v1a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9",
        "M12 12v3",
      ],
      size,
    ),
  pencil: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M21.2 6.8a2.8 2.8 0 0 0-4-4L3.8 16.2 3 21l4.8-.8z", "m15 5 4 4"], size),
  eye: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(
      h,
      ["M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6"],
      size,
    ),
  globe: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(
      h,
      [
        "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20",
        "M2 12h20",
        "M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20",
      ],
      size,
    ),
  bot: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M12 8V4H8", "M4 8h16v12H4z", "M2 14h2", "M20 14h2", "M15 13v2", "M9 13v2"], size),
  brain: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(
      h,
      [
        "M12 5a3 3 0 1 0-6 .1A4 4 0 0 0 4 12a4 4 0 0 0 2 6.5A3.5 3.5 0 0 0 12 19z",
        "M12 5a3 3 0 1 1 6 .1A4 4 0 0 1 20 12a4 4 0 0 1-2 6.5A3.5 3.5 0 0 1 12 19z",
      ],
      size,
    ),
  wrench: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M14.7 6.3a4 4 0 0 0 5 5L22 14l-8 8-2.3-2.3a4 4 0 0 0-5-5L2 10l8-8z"], size),
  listTodo: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M3 5h4v4H3z", "m3 17 2 2 4-4", "M13 6h8", "M13 12h8", "M13 18h8"], size),
  alert: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(
      h,
      [
        "m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3",
        "M12 9v4",
        "M12 17h.01",
      ],
      size,
    ),
  arrowDown: <Msg>(h: Html.H<Msg>, size = 14) => icon(h, ["M12 5v14", "m19 12-7 7-7-7"], size),
  chevronUp: <Msg>(h: Html.H<Msg>, size = 12) => icon(h, ["m18 15-6-6-6 6"], size),
  minimize: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["m14 10 7-7", "M20 10h-6V4", "m3 21 7-7", "M4 14h6v6"], size),
  file: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z", "M14 2v6h6"], size),
  send: <Msg>(h: Html.H<Msg>, size = 12) => icon(h, ["m22 2-7 20-4-9-9-4z", "M22 2 11 13"], size),
  externalLink: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(
      h,
      ["M15 3h6v6", "M10 14 21 3", "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"],
      size,
    ),
  key: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M15.5 7.5a3.5 3.5 0 1 0 0 .01", "m13 10-9 9", "m7 16 3 3", "m10 13 2 2"], size),
  reply: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M9 17 4 12l5-5", "M20 18v-2a4 4 0 0 0-4-4H4"], size),
  maximize: <Msg>(h: Html.H<Msg>, size = 12) =>
    icon(h, ["M15 3h6v6", "M9 21H3v-6", "m21 3-7 7", "m3 21 7-7"], size),
};
