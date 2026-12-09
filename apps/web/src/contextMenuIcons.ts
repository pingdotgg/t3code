import type { ContextMenuItem } from "@t3tools/contracts";

const SVG_NS = "http://www.w3.org/2000/svg";
// 32px PNGs map to 16pt @2x in Electron menus; a 30px draw inset by 1px matches web's 15px icons.
const NATIVE_ICON_CANVAS_PX = 32;
const NATIVE_ICON_INSET_PX = 1;
const NATIVE_ICON_DRAW_PX = NATIVE_ICON_CANVAS_PX - NATIVE_ICON_INSET_PX * 2;
const NATIVE_ICON_STROKE_WIDTH = "1.85";

interface ContextMenuIconNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
}

type ContextMenuIconRegistry = Readonly<Record<string, ReadonlyArray<ContextMenuIconNode>>>;

const CONTEXT_MENU_ICON_PATHS: ContextMenuIconRegistry = {
  "app-window": [
    { tag: "rect", attrs: { x: "2", y: "4", width: "20", height: "16", rx: "2" } },
    { tag: "path", attrs: { d: "M10 4v4" } },
    { tag: "path", attrs: { d: "M2 8h20" } },
    { tag: "path", attrs: { d: "M6 4v4" } },
  ],
  archive: [
    { tag: "rect", attrs: { width: "20", height: "5", x: "2", y: "3", rx: "1" } },
    { tag: "path", attrs: { d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" } },
    { tag: "path", attrs: { d: "M10 12h4" } },
  ],
  "archive-restore": [
    { tag: "rect", attrs: { width: "20", height: "5", x: "2", y: "3", rx: "1" } },
    { tag: "path", attrs: { d: "M4 8v11a2 2 0 0 0 2 2h2" } },
    { tag: "path", attrs: { d: "M20 8v11a2 2 0 0 1-2 2h-2" } },
    { tag: "path", attrs: { d: "m9 15 3-3 3 3" } },
    { tag: "path", attrs: { d: "M12 12v9" } },
  ],
  "arrow-down-to-line": [
    { tag: "path", attrs: { d: "M12 17V3" } },
    { tag: "path", attrs: { d: "m6 11 6 6 6-6" } },
    { tag: "path", attrs: { d: "M19 21H5" } },
  ],
  "arrow-right-to-line": [
    { tag: "path", attrs: { d: "M17 12H3" } },
    { tag: "path", attrs: { d: "m11 18 6-6-6-6" } },
    { tag: "path", attrs: { d: "M21 5v14" } },
  ],
  "arrow-up-right": [
    { tag: "path", attrs: { d: "M7 7h10v10" } },
    { tag: "path", attrs: { d: "M7 17 17 7" } },
  ],
  "at-sign": [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "4" } },
    { tag: "path", attrs: { d: "M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" } },
  ],
  check: [{ tag: "path", attrs: { d: "M20 6 9 17l-5-5" } }],
  "chevron-right": [{ tag: "path", attrs: { d: "m9 19 7-7-7-7" } }],
  "circle-check": [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "10" } },
    { tag: "path", attrs: { d: "m9 12 2 2 4-4" } },
  ],
  "clipboard-paste": [
    { tag: "path", attrs: { d: "M11 14h10" } },
    { tag: "path", attrs: { d: "M16 4h2a2 2 0 0 1 2 2v1.344" } },
    { tag: "path", attrs: { d: "m17 18 4-4-4-4" } },
    {
      tag: "path",
      attrs: { d: "M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 1.793-1.113" },
    },
    { tag: "rect", attrs: { x: "8", y: "2", width: "8", height: "4", rx: "1" } },
  ],
  clock: [
    { tag: "path", attrs: { d: "M12 6v6l4 2" } },
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "10" } },
  ],
  "columns-2": [
    { tag: "rect", attrs: { width: "18", height: "18", x: "3", y: "3", rx: "2" } },
    { tag: "path", attrs: { d: "M12 3v18" } },
  ],
  copy: [
    { tag: "rect", attrs: { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" } },
    { tag: "path", attrs: { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" } },
  ],
  "copy-plus": [
    { tag: "line", attrs: { x1: "15", x2: "15", y1: "12", y2: "18" } },
    { tag: "line", attrs: { x1: "12", x2: "18", y1: "15", y2: "15" } },
    { tag: "rect", attrs: { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" } },
    { tag: "path", attrs: { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" } },
  ],
  "copy-x": [
    { tag: "line", attrs: { x1: "12", x2: "18", y1: "12", y2: "18" } },
    { tag: "line", attrs: { x1: "12", x2: "18", y1: "18", y2: "12" } },
    { tag: "rect", attrs: { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" } },
    { tag: "path", attrs: { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" } },
  ],
  download: [
    { tag: "path", attrs: { d: "M12 15V3" } },
    { tag: "path", attrs: { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" } },
    { tag: "path", attrs: { d: "m7 10 5 5 5-5" } },
  ],
  "external-link": [
    { tag: "path", attrs: { d: "M15 3h6v6" } },
    { tag: "path", attrs: { d: "M10 14 21 3" } },
    { tag: "path", attrs: { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" } },
  ],
  eye: [
    {
      tag: "path",
      attrs: {
        d: "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0",
      },
    },
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } },
  ],
  "file-diff": [
    { tag: "path", attrs: { d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" } },
    { tag: "path", attrs: { d: "M9 10h6" } },
    { tag: "path", attrs: { d: "M12 13V7" } },
    { tag: "path", attrs: { d: "M9 17h6" } },
  ],
  folder: [
    {
      tag: "path",
      attrs: {
        d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
      },
    },
  ],
  "folder-plus": [
    { tag: "path", attrs: { d: "M12 10v6" } },
    { tag: "path", attrs: { d: "M9 13h6" } },
    {
      tag: "path",
      attrs: {
        d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
      },
    },
  ],
  "folder-tree": [
    {
      tag: "path",
      attrs: {
        d: "M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z",
      },
    },
    { tag: "path", attrs: { d: "M3 5a2 2 0 0 0 2 2h3" } },
    { tag: "path", attrs: { d: "M3 3v13a2 2 0 0 0 2 2h3" } },
  ],
  "git-branch": [
    { tag: "line", attrs: { x1: "6", x2: "6", y1: "3", y2: "15" } },
    { tag: "circle", attrs: { cx: "18", cy: "6", r: "3" } },
    { tag: "circle", attrs: { cx: "6", cy: "18", r: "3" } },
    { tag: "path", attrs: { d: "M18 9a9 9 0 0 1-9 9" } },
  ],
  globe: [
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "10" } },
    { tag: "path", attrs: { d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" } },
    { tag: "path", attrs: { d: "M2 12h20" } },
  ],
  hash: [
    { tag: "line", attrs: { x1: "4", x2: "20", y1: "9", y2: "9" } },
    { tag: "line", attrs: { x1: "4", x2: "20", y1: "15", y2: "15" } },
    { tag: "line", attrs: { x1: "10", x2: "8", y1: "3", y2: "21" } },
    { tag: "line", attrs: { x1: "16", x2: "14", y1: "3", y2: "21" } },
  ],
  image: [
    { tag: "rect", attrs: { width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2" } },
    { tag: "circle", attrs: { cx: "9", cy: "9", r: "2" } },
    { tag: "path", attrs: { d: "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" } },
  ],
  "layers-2": [
    {
      tag: "path",
      attrs: {
        d: "M13 13.74a2 2 0 0 1-2 0L2.5 8.87a1 1 0 0 1 0-1.74L11 2.26a2 2 0 0 1 2 0l8.5 4.87a1 1 0 0 1 0 1.74z",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "m20 14.285 1.5.845a1 1 0 0 1 0 1.74L13 21.74a2 2 0 0 1-2 0l-8.5-4.87a1 1 0 0 1 0-1.74l1.5-.845",
      },
    },
  ],
  link: [
    { tag: "path", attrs: { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" } },
    { tag: "path", attrs: { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" } },
  ],
  "list-tree": [
    { tag: "path", attrs: { d: "M21 12h-8" } },
    { tag: "path", attrs: { d: "M21 6H8" } },
    { tag: "path", attrs: { d: "M21 18h-8" } },
    { tag: "path", attrs: { d: "M3 6v4c0 1.1.9 2 2 2h3" } },
    { tag: "path", attrs: { d: "M3 10v6c0 1.1.9 2 2 2h3" } },
  ],
  "mail-open": [
    {
      tag: "path",
      attrs: {
        d: "M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z",
      },
    },
    { tag: "path", attrs: { d: "m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10" } },
  ],
  maximize: [
    { tag: "path", attrs: { d: "M8 3H5a2 2 0 0 0-2 2v3" } },
    { tag: "path", attrs: { d: "M21 8V5a2 2 0 0 0-2-2h-3" } },
    { tag: "path", attrs: { d: "M3 16v3a2 2 0 0 0 2 2h3" } },
    { tag: "path", attrs: { d: "M16 21h3a2 2 0 0 0 2-2v-3" } },
  ],
  "message-square": [
    {
      tag: "path",
      attrs: {
        d: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
      },
    },
  ],
  "message-square-plus": [
    {
      tag: "path",
      attrs: {
        d: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
      },
    },
    { tag: "path", attrs: { d: "M12 8v6" } },
    { tag: "path", attrs: { d: "M9 11h6" } },
  ],
  "messages-square": [
    {
      tag: "path",
      attrs: {
        d: "M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1",
      },
    },
  ],
  "monitor-up": [
    { tag: "path", attrs: { d: "m9 10 3-3 3 3" } },
    { tag: "path", attrs: { d: "M12 13V7" } },
    { tag: "rect", attrs: { width: "20", height: "14", x: "2", y: "3", rx: "2" } },
    { tag: "path", attrs: { d: "M12 17v4" } },
    { tag: "path", attrs: { d: "M8 21h8" } },
  ],
  "panel-bottom": [
    { tag: "rect", attrs: { width: "18", height: "18", x: "3", y: "3", rx: "2" } },
    { tag: "path", attrs: { d: "M3 15h18" } },
  ],
  "panel-right": [
    { tag: "rect", attrs: { width: "18", height: "18", x: "3", y: "3", rx: "2" } },
    { tag: "path", attrs: { d: "M15 3v18" } },
  ],
  pencil: [
    {
      tag: "path",
      attrs: {
        d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
      },
    },
    { tag: "path", attrs: { d: "m15 5 4 4" } },
  ],
  pin: [
    { tag: "path", attrs: { d: "M12 17v5" } },
    {
      tag: "path",
      attrs: {
        d: "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
      },
    },
  ],
  "pin-off": [
    { tag: "path", attrs: { d: "M12 17v5" } },
    { tag: "path", attrs: { d: "M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89" } },
    { tag: "path", attrs: { d: "m2 2 20 20" } },
    {
      tag: "path",
      attrs: {
        d: "M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11",
      },
    },
  ],
  "refresh-cw": [
    { tag: "path", attrs: { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" } },
    { tag: "path", attrs: { d: "M21 3v5h-5" } },
    { tag: "path", attrs: { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" } },
    { tag: "path", attrs: { d: "M8 16H3v5" } },
  ],
  settings: [
    {
      tag: "path",
      attrs: {
        d: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.38a2 2 0 0 0-.73-2.73l-.15-.09a2 2 0 0 1-1-1.74v-.51a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
      },
    },
    { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } },
  ],
  "square-pen": [
    { tag: "path", attrs: { d: "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" } },
    {
      tag: "path",
      attrs: {
        d: "M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z",
      },
    },
  ],
  "square-arrow-down-left": [
    { tag: "rect", attrs: { width: "18", height: "18", x: "3", y: "3", rx: "2" } },
    { tag: "path", attrs: { d: "m16 8-8 8" } },
    { tag: "path", attrs: { d: "M16 16H8V8" } },
  ],
  "square-arrow-out-up-right": [
    {
      tag: "path",
      attrs: { d: "M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" },
    },
    { tag: "path", attrs: { d: "m21 3-9 9" } },
    { tag: "path", attrs: { d: "M15 3h6v6" } },
  ],
  terminal: [
    { tag: "polyline", attrs: { points: "4 17 10 11 4 5" } },
    { tag: "line", attrs: { x1: "12", x2: "20", y1: "19", y2: "19" } },
  ],
  "text-search": [
    { tag: "path", attrs: { d: "M21 5H3" } },
    { tag: "path", attrs: { d: "M10 12H3" } },
    { tag: "path", attrs: { d: "M10 19H3" } },
    { tag: "circle", attrs: { cx: "17", cy: "15", r: "3" } },
    { tag: "path", attrs: { d: "m21 19-1.9-1.9" } },
  ],
  "text-select": [
    { tag: "path", attrs: { d: "M14 21h1" } },
    { tag: "path", attrs: { d: "M14 3h1" } },
    { tag: "path", attrs: { d: "M19 3a2 2 0 0 1 2 2" } },
    { tag: "path", attrs: { d: "M21 14v1" } },
    { tag: "path", attrs: { d: "M21 19a2 2 0 0 1-2 2" } },
    { tag: "path", attrs: { d: "M21 9v1" } },
    { tag: "path", attrs: { d: "M3 14v1" } },
    { tag: "path", attrs: { d: "M3 9v1" } },
    { tag: "path", attrs: { d: "M5 21a2 2 0 0 1-2-2" } },
    { tag: "path", attrs: { d: "M5 3a2 2 0 0 0-2 2" } },
    { tag: "path", attrs: { d: "M7 12h10" } },
    { tag: "path", attrs: { d: "M7 16h6" } },
    { tag: "path", attrs: { d: "M7 8h8" } },
    { tag: "path", attrs: { d: "M9 21h1" } },
    { tag: "path", attrs: { d: "M9 3h1" } },
  ],
  timer: [
    { tag: "line", attrs: { x1: "10", x2: "14", y1: "2", y2: "2" } },
    { tag: "line", attrs: { x1: "12", x2: "15", y1: "14", y2: "11" } },
    { tag: "circle", attrs: { cx: "12", cy: "14", r: "8" } },
  ],
  trash: [
    { tag: "path", attrs: { d: "M3 6h18" } },
    { tag: "path", attrs: { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" } },
    { tag: "path", attrs: { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" } },
    { tag: "line", attrs: { x1: "10", x2: "10", y1: "11", y2: "17" } },
    { tag: "line", attrs: { x1: "14", x2: "14", y1: "11", y2: "17" } },
  ],
  ungroup: [
    { tag: "rect", attrs: { width: "8", height: "6", x: "5", y: "4", rx: "1" } },
    { tag: "rect", attrs: { width: "8", height: "6", x: "11", y: "14", rx: "1" } },
  ],
  unlink: [
    {
      tag: "path",
      attrs: {
        d: "m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71",
      },
    },
    { tag: "line", attrs: { x1: "8", x2: "8", y1: "2", y2: "5" } },
    { tag: "line", attrs: { x1: "2", x2: "5", y1: "8", y2: "8" } },
    { tag: "line", attrs: { x1: "16", x2: "16", y1: "19", y2: "22" } },
    { tag: "line", attrs: { x1: "19", x2: "22", y1: "16", y2: "16" } },
  ],
  "user-plus": [
    { tag: "path", attrs: { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" } },
    { tag: "circle", attrs: { cx: "9", cy: "7", r: "4" } },
    { tag: "line", attrs: { x1: "19", x2: "19", y1: "8", y2: "14" } },
    { tag: "line", attrs: { x1: "22", x2: "16", y1: "11", y2: "11" } },
  ],
  "volume-2": [
    {
      tag: "path",
      attrs: {
        d: "M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z",
      },
    },
    { tag: "path", attrs: { d: "M16 9a5 5 0 0 1 0 6" } },
    { tag: "path", attrs: { d: "M19.364 18.364a9 9 0 0 0 0-12.728" } },
  ],
  "volume-x": [
    {
      tag: "path",
      attrs: {
        d: "M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z",
      },
    },
    { tag: "line", attrs: { x1: "22", x2: "16", y1: "9", y2: "15" } },
    { tag: "line", attrs: { x1: "16", x2: "22", y1: "9", y2: "15" } },
  ],
  x: [
    { tag: "path", attrs: { d: "M18 6 6 18" } },
    { tag: "path", attrs: { d: "m6 6 12 12" } },
  ],
};

export function hasContextMenuIcon(name: string): boolean {
  return Object.hasOwn(CONTEXT_MENU_ICON_PATHS, name);
}

export function createContextMenuIconSvg(
  name: string,
  tone: "neutral" | "destructive",
): SVGSVGElement | null {
  const paths = CONTEXT_MENU_ICON_PATHS[name];
  if (!paths || typeof document.createElementNS !== "function") {
    return null;
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("xmlns", SVG_NS);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute(
    "class",
    tone === "destructive" ? "size-[15px] shrink-0 text-current" : "size-[15px] shrink-0",
  );
  for (const node of paths) {
    const child = document.createElementNS(SVG_NS, node.tag);
    for (const [key, value] of Object.entries(node.attrs)) {
      child.setAttribute(key, value);
    }
    svg.appendChild(child);
  }
  return svg;
}

interface RasterSurface {
  readonly canvas: HTMLCanvasElement;
  readonly context: CanvasRenderingContext2D;
}

let cachedSurface: RasterSurface | undefined;
const templateIconCache = new Map<string, Promise<string | null>>();

function getRasterSurface(): RasterSurface | null {
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return null;
  }
  if (cachedSurface !== undefined && cachedSurface.canvas.ownerDocument === document) {
    return cachedSurface;
  }
  const canvas = document.createElement("canvas");
  if (typeof canvas.getContext !== "function") {
    return null;
  }
  canvas.width = NATIVE_ICON_CANVAS_PX;
  canvas.height = NATIVE_ICON_CANVAS_PX;
  const context = canvas.getContext("2d");
  if (context === null) {
    return null;
  }
  cachedSurface = { canvas, context };
  return cachedSurface;
}

function buildTemplateSvgDataUrl(nodes: ReadonlyArray<ContextMenuIconNode>): string {
  const inner = nodes
    .map((node) => {
      const attrs = Object.entries(node.attrs)
        .map(([key, value]) => `${key}="${value}"`)
        .join(" ");
      return `<${node.tag} ${attrs}/>`;
    })
    .join("");
  const svg = `<svg xmlns="${SVG_NS}" viewBox="0 0 24 24" width="${NATIVE_ICON_DRAW_PX}" height="${NATIVE_ICON_DRAW_PX}" fill="none" stroke="#000000" stroke-width="${NATIVE_ICON_STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

async function rasterizeTemplateIcon(name: string): Promise<string | null> {
  const nodes = CONTEXT_MENU_ICON_PATHS[name];
  if (!nodes) return null;
  const surface = getRasterSurface();
  if (!surface) return null;
  try {
    const image = new Image();
    if (typeof image.decode !== "function") return null;
    image.src = buildTemplateSvgDataUrl(nodes);
    await image.decode();
    surface.context.clearRect(0, 0, NATIVE_ICON_CANVAS_PX, NATIVE_ICON_CANVAS_PX);
    surface.context.drawImage(
      image,
      NATIVE_ICON_INSET_PX,
      NATIVE_ICON_INSET_PX,
      NATIVE_ICON_DRAW_PX,
      NATIVE_ICON_DRAW_PX,
    );
    const dataUrl = surface.canvas.toDataURL("image/png");
    return dataUrl.startsWith("data:image/png;") ? dataUrl : null;
  } catch {
    return null;
  }
}

function loadTemplateIcon(name: string): Promise<string | null> {
  const existing = templateIconCache.get(name);
  if (existing !== undefined) {
    return existing;
  }
  const pending = rasterizeTemplateIcon(name).then((result) => {
    if (result === null) {
      templateIconCache.delete(name);
    }
    return result;
  });
  templateIconCache.set(name, pending);
  return pending;
}

function collectIconNames<T extends string>(
  entries: readonly ContextMenuItem<T>[],
  names: Set<string>,
): void {
  for (const item of entries) {
    if (
      item.header !== true &&
      typeof item.checked !== "boolean" &&
      item.iconImage === undefined &&
      typeof item.icon === "string" &&
      hasContextMenuIcon(item.icon)
    ) {
      names.add(item.icon);
    }
    if (item.children) {
      collectIconNames(item.children, names);
    }
  }
}

function attachNativeIcons<T extends string>(
  entries: readonly ContextMenuItem<T>[],
  resolved: ReadonlyMap<string, string>,
): readonly ContextMenuItem<T>[] {
  let changed = false;
  const next = entries.map((item) => {
    const nextChildren = item.children ? attachNativeIcons(item.children, resolved) : undefined;
    const iconImage =
      item.header !== true &&
      typeof item.checked !== "boolean" &&
      item.iconImage === undefined &&
      typeof item.icon === "string"
        ? resolved.get(item.icon)
        : undefined;
    if (iconImage === undefined && nextChildren === item.children) {
      return item;
    }
    changed = true;
    return {
      ...item,
      ...(iconImage === undefined ? {} : { iconImage }),
      ...(nextChildren === undefined ? {} : { children: nextChildren }),
    };
  });
  return changed ? next : entries;
}

// Electron native menus require bitmaps; keep `icon` alongside `iconImage` so the main
// process marks monochrome icons as macOS template images and tints them on Windows/Linux.
export async function enrichContextMenuItemsWithNativeIcons<T extends string>(
  items: readonly ContextMenuItem<T>[],
): Promise<readonly ContextMenuItem<T>[]> {
  if (getRasterSurface() === null) {
    return items;
  }
  const names = new Set<string>();
  collectIconNames(items, names);
  if (names.size === 0) {
    return items;
  }
  const resolved = new Map<string, string>();
  await Promise.all(
    Array.from(names, async (name) => {
      const dataUrl = await loadTemplateIcon(name);
      if (dataUrl !== null) {
        resolved.set(name, dataUrl);
      }
    }),
  );
  if (resolved.size === 0) {
    return items;
  }
  return attachNativeIcons(items, resolved);
}
