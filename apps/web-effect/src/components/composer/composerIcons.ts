import type { Html } from "@effect/ui/html";
import { LUCIDE_STROKE_WIDTH } from "../../ui/index.ts";

const maskUrl = (paths: ReadonlyArray<string>) => {
  const markup = paths.map((d) => `<path d='${d}'/>`).join("");
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='${LUCIDE_STROKE_WIDTH}' stroke-linecap='round' stroke-linejoin='round'>${markup}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
};

const icon = <Msg>(h: Html.H<Msg>, paths: ReadonlyArray<string>, size: number) => {
  const url = maskUrl(paths);
  return h.span
    .attr("aria-hidden", "true")
    .attr(
      "style",
      `width:${size}px;height:${size}px;background-color:currentColor;mask-image:${url};-webkit-mask-image:${url};mask-repeat:no-repeat;-webkit-mask-repeat:no-repeat;mask-size:contain;-webkit-mask-size:contain;mask-position:center;-webkit-mask-position:center`,
    )
    .class("inline-block shrink-0");
};

export const ComposerIcons = {
  lock: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(h, ["M7 11V7a5 5 0 0 1 10 0v4", "M5 11h14v10H5z"], size),
  penLine: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(h, ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"], size),
  shieldCheck: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(h, ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10", "m9 12 2 2 4-4"], size),
  shieldOff: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(
      h,
      [
        "m2 2 20 20",
        "M5 5v7c0 6 7 10 7 10a16 16 0 0 0 4.6-3.6",
        "M9.3 3.3 12 2l8 3v7a9 9 0 0 1-.6 3.3",
      ],
      size,
    ),
  listPlus: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(h, ["M11 12H3", "M16 6H3", "M16 18H3", "M18 9v6", "M21 12h-6"], size),
  cornerUpRight: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(h, ["m15 14 5-5-5-5", "M4 20v-7a4 4 0 0 1 4-4h12"], size),
  folderGit: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(
      h,
      [
        "M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z",
        "M12 10v6",
        "M12 10a2 2 0 1 0 0 0",
      ],
      size,
    ),
  wand: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(h, ["m15 4-1 1", "M3 21l9-9", "M12.2 6.2 11 5", "M18 9l1-1", "M17 3v2", "M21 7h-2"], size),
  image: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(h, ["M3 3h18v18H3z", "M9 10a1 1 0 1 0 0-2 1 1 0 0 0 0 2", "m21 15-5-5L5 21"], size),
  sparkle: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(h, ["M12 3v4", "M12 17v4", "M3 12h4", "M17 12h4", "m6 6 2 2", "m16 16 2 2"], size),
  mic: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(
      h,
      [
        "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z",
        "M19 10v2a7 7 0 0 1-14 0v-2",
        "M12 19v3",
      ],
      size,
    ),
  gitFork: <Msg>(h: Html.H<Msg>, size = 13) =>
    icon(
      h,
      [
        "M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
        "M18 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
        "M12 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6",
        "M18 9v2a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9",
        "M12 13v2",
      ],
      size,
    ),
};
