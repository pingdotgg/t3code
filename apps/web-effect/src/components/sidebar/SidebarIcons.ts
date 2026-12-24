import type * as Html from "effect/ui/html/Html";
import { LUCIDE_STROKE_WIDTH } from "../../ui/index.ts";

// Lucide paths for the sidebar glyphs Icons.ts does not carry, drawn the same way.
function maskIcon<Msg>(h: Html.H<Msg>, paths: ReadonlyArray<string>, size: number) {
  const markup = paths.map((d) => `<path d='${d}'/>`).join("");
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='${LUCIDE_STROKE_WIDTH}' stroke-linecap='round' stroke-linejoin='round'>${markup}</svg>`;
  const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  return h.span
    .attr("aria-hidden", "true")
    .attr(
      "style",
      [
        `width:${size}px`,
        `height:${size}px`,
        "background-color:currentColor",
        `mask-image:${url}`,
        `-webkit-mask-image:${url}`,
        "mask-repeat:no-repeat",
        "-webkit-mask-repeat:no-repeat",
        "mask-size:contain",
        "-webkit-mask-size:contain",
      ].join(";"),
    )
    .class("inline-block shrink-0");
}

const CIRCLE = "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z";

export const SidebarIcons = {
  undo: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(h, ["M9 14 4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"], size),
  alarmClock: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z",
        "M12 9v4l2 2",
        "M5 3 2 6",
        "m22 6-3-3",
        "M6.38 18.7 4 21",
        "M17.64 18.67 20 21",
      ],
      size,
    ),
  alarmClockOff: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M6.87 6.87a8 8 0 1 0 11.26 11.26",
        "M19.9 14.25a8 8 0 0 0-9.15-9.15",
        "m22 6-3-3",
        "M6.26 18.67 4 21",
        "m2 2 20 20",
        "M4 4 2 6",
      ],
      size,
    ),
  circleDashed: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M10.1 2.18a9.93 9.93 0 0 1 3.8 0",
        "M17.6 3.71a9.95 9.95 0 0 1 2.69 2.7",
        "M21.82 10.1a9.93 9.93 0 0 1 0 3.8",
        "M20.29 17.6a9.95 9.95 0 0 1-2.7 2.69",
        "M13.9 21.82a9.94 9.94 0 0 1-3.8 0",
        "M6.4 20.29a9.95 9.95 0 0 1-2.69-2.7",
        "M2.18 13.9a9.93 9.93 0 0 1 0-3.8",
        "M3.71 6.4a9.95 9.95 0 0 1 2.7-2.69",
      ],
      size,
    ),
  circleAlert: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(h, [CIRCLE, "M12 8v4", "M12 16h.01"], size),
  circleCheck: <Msg>(h: Html.H<Msg>, size = 13) => maskIcon(h, [CIRCLE, "m9 12 2 2 4-4"], size),
  shieldQuestion: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
        "M9.1 9a3 3 0 0 1 5.82 1c0 2-3 3-3 3",
        "M12 17h.01",
      ],
      size,
    ),
  messageQuestion: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      ["M7.9 20A9 9 0 1 0 4 16.1L2 22Z", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 17h.01"],
      size,
    ),
  user: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(h, ["M12 13a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z", "M20 21a8 8 0 0 0-16 0"], size),
  circleDotDashed: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M10.1 2.18a9.93 9.93 0 0 1 3.8 0",
        "M17.6 3.71a9.95 9.95 0 0 1 2.69 2.7",
        "M21.82 10.1a9.93 9.93 0 0 1 0 3.8",
        "M20.29 17.6a9.95 9.95 0 0 1-2.7 2.69",
        "M13.9 21.82a9.94 9.94 0 0 1-3.8 0",
        "M6.4 20.29a9.95 9.95 0 0 1-2.69-2.7",
        "M2.18 13.9a9.93 9.93 0 0 1 0-3.8",
        "M3.71 6.4a9.95 9.95 0 0 1 2.7-2.69",
        "M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z",
      ],
      size,
    ),
  pinOff: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M12 17v5",
        "M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89",
        "m2 2 20 20",
        "M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11",
      ],
      size,
    ),
  copy: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M20 8h-10a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2Z",
        "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
      ],
      size,
    ),
  mailOpen: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z",
        "m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10",
      ],
      size,
    ),
  gitFork: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M12 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
        "M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
        "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
        "M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9",
        "M12 12v3",
      ],
      size,
    ),
  timer: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(h, ["M10 2h4", "m12 14 3-3", "M12 22a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z"], size),
  folderTree: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      [
        "M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
        "M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
        "M3 5a2 2 0 0 0 2 2h3",
        "M3 3v13a2 2 0 0 0 2 2h3",
      ],
      size,
    ),
  hash: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(h, ["M4 9h16", "M4 15h16", "M10 3 8 21", "M16 3l-2 18"], size),
  messageSquarePlus: <Msg>(h: Html.H<Msg>, size = 13) =>
    maskIcon(
      h,
      ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z", "M12 7v6", "M9 10h6"],
      size,
    ),
};
