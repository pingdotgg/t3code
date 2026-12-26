import type * as Html from "effect/ui/html/Html";
import {
  ArrowUpRight,
  Box,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  CircleAlert,
  Ellipsis,
  House,
  Keyboard,
  Maximize,
  Minus,
  Moon,
  Play,
  Power,
  RotateCcw,
  SlidersHorizontal,
  Smartphone,
  Square,
  Sun,
  Type,
  X,
} from "lucide";

import { LucideIcon, type LucideIconNode } from "../../ui/Lucide.ts";

const icon =
  (node: LucideIconNode) =>
  <M>(h: Html.H<M>, size = 16) =>
    LucideIcon(h, node, { size });

/** The lucide icons apps/web's device panel draws. */
export const DeviceIcons = {
  arrowUpRight: icon(ArrowUpRight),
  box: icon(Box),
  camera: icon(Camera),
  check: icon(Check),
  chevronDown: icon(ChevronDown),
  chevronLeft: icon(ChevronLeft),
  circleAlert: icon(CircleAlert),
  ellipsis: icon(Ellipsis),
  home: icon(House),
  keyboard: icon(Keyboard),
  maximize: icon(Maximize),
  minus: icon(Minus),
  moon: icon(Moon),
  play: icon(Play),
  power: icon(Power),
  rotate: icon(RotateCcw),
  sliders: icon(SlidersHorizontal),
  smartphone: icon(Smartphone),
  square: icon(Square),
  sun: icon(Sun),
  type: icon(Type),
  x: icon(X),
};

const STANCE_PATHS = {
  laptop:
    "M2.7351 12.9857 L15.8128 11.4159 L14.4114 3.3787 C14.1943 2.134 13.1275 1.2319 12.0283 1.3639 L2.9308 2.4559 C1.8317 2.5879 1.1167 3.7038 1.3337 4.9485 L2.7351 12.9857 Z M2.7351 12.9857 L15.8128 11.4159 L19.9103 12.8914 C20.5449 13.1199 20.1683 13.4121 19.0692 13.5441 L9.9717 14.6361 C8.8725 14.7681 7.4672 14.6898 6.8326 14.4612 L2.7351 12.9857 Z",
  tent: "M3.2522 2.7267 L18.7478 1.4816 L16.696 9.7017 C16.3782 10.9748 15.0649 12.0915 13.7626 12.1962 L2.983 13.0623 C1.6807 13.167 0.8826 12.2199 1.2004 10.9468 L3.2522 2.7267 Z M3.2522 2.7267 L18.7478 1.4816 L20.7996 10.6909 C21.1174 12.1172 20.3193 13.3581 19.017 13.4628 L8.2374 14.3289 C6.9351 14.4336 5.6218 13.3623 5.304 11.936 L3.2522 2.7267 Z",
} as const;

export type DuoGlyphPose = "closed" | "book" | "open" | "laptop" | "tent";

/** Ported from apps/web/src/components/device/DeviceDuoGlyph.tsx. */
export const DuoGlyph = <M>(h: Html.H<M>, pose: DuoGlyphPose, rotated = false) => {
  const stance = pose === "laptop" || pose === "tent";
  const shapes: Array<readonly [string, Record<string, string>]> = stance
    ? [["path", { d: STANCE_PATHS[pose] }]]
    : pose === "closed"
      ? [
          ["rect", { x: "5.8", y: "3", width: "12.4", height: "18", rx: "2.2" }],
          ["circle", { cx: "15.4", cy: "5.7", r: ".6", fill: "currentColor", stroke: "none" }],
          ["path", { d: "M10.6 18.2h2.8" }],
        ]
      : pose === "book"
        ? [
            [
              "path",
              {
                d: "M4.6 18.1V5.9Q4.6 4.9 5.9 4.9L12 7.5L18.1 4.9Q19.4 4.9 19.4 5.9V18.1Q19.4 19.1 18.1 19.1L12 16.5L5.9 19.1Q4.6 19.1 4.6 18.1Z",
              },
            ],
          ]
        : [
            ["rect", { x: "2.5", y: "5", width: "19", height: "14", rx: "2.4" }],
            ["path", { d: "M10.5 16.3h3" }],
          ];
  return h
    .el("svg")
    .attrs({
      xmlns: "http://www.w3.org/2000/svg",
      viewBox: stance ? "0 0 22 16" : "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": stance ? "1.25" : "1.35",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    })
    .attr("aria-hidden", "true")
    .attr("class", rotated ? "size-7 shrink-0 rotate-90" : "size-7 shrink-0")
    .children(shapes.map(([tag, attrs], index) => h.el(tag).key(String(index)).attrs(attrs)));
};
