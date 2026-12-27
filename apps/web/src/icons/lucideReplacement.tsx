// The app's icon set: `vite/iconSet.ts` hands this module to every "lucide-react" import, so
// components keep Lucide's names. Solid drawings are Pierre's (pierreDrawings.ts); most line
// drawings are refurnish's (https://github.com/maria-rcks/refurnish, MIT); the rest are Lucide's.

import { type IconNodes, lineIcon, solidIcon } from "./iconFactory";
import {
  pierreTriangleBang,
  pierreArchive,
  pierreArrowDown,
  pierreArrowUpDown,
  pierreArrowLeft,
  pierreArrowRight,
  pierreSwap,
  pierreArrowUp,
  pierreStatePush,
  pierreArrowUpRight,
  pierreAt,
  pierreBookmark,
  pierreBookOpen,
  pierreBookmarkFill,
  pierreAgent,
  pierreBox,
  pierreBuilding,
  pierreCalendar,
  pierreBarChart,
  pierreCheck,
  pierreCheckCheck,
  pierreCircleCheck,
  pierreChevron,
  pierreChevronsContract,
  pierreChevrons,
  pierreCircleFill,
  pierreCircle,
  pierreCircleBang,
  pierreCircleCheckFill,
  pierreCircleDash,
  pierreCircleQuestion,
  pierreCircleSlash,
  pierreCircleX,
  pierreCopy,
  pierreCircleClock,
  pierreCode,
  pierreDiffSplit,
  pierreArrowTrayDown,
  pierreEyeFill,
  pierreEye,
  pierreEyeSlash,
  pierreFile,
  pierreFileCode,
  pierreSquircleDiffstat,
  pierreFileSpreadsheet,
  pierreFileText,
  pierreArrowsRowCollapse,
  pierreFolderFill,
  pierreFolder,
  pierreFolderCode,
  pierreFolderOpen,
  pierreFolderBadgePlus,
  pierreFileTree,
  pierreBranch,
  pierreCommit,
  pierreMerge,
  pierreGlobe,
  pierreGlobeLines,
  pierreHash,
  pierreClockArrow,
  pierreHome,
  pierreImage,
  pierreInbox,
  pierreCircleInfo,
  pierreKey,
  pierreBulb,
  pierreLink,
  pierreUnlink,
  pierreListCheck,
  pierreFilter,
  pierreLoader,
  pierreLock,
  pierreUnlock,
  pierreArrowTrayIn,
  pierreEnvelope,
  pierreArrows,
  pierreComment,
  pierreCommentFill,
  pierreCommentPlus,
  pierreMicFill,
  pierreMic,
  pierreMicSlash,
  pierreArrowsContract,
  pierreMinus,
  pierreColorModeDark,
  pierreCursor,
  pierreSidebarLeft,
  pierreArrowBarLeft,
  pierreSidebarRight,
  pierrePaperclip,
  pierrePencil,
  pierreParagraph,
  pierrePlus,
  pierreBlockquote,
  pierreDiffStacked,
  pierreLogs,
  pierreMagnifyingGlass,
  pierreServer,
  pierreGear,
  pierreSliders,
  pierreShield,
  pierreSquircleDash,
  pierreMenu,
  pierreSquirclePencil,
  pierreStarFill,
  pierreStar,
  pierreColorModeLight,
  pierreTag,
  pierreSquircleTerminal,
  pierreWordWrap,
  pierreTrash,
  pierreLineGraph,
  pierreType,
  pierreArrowsRowExpand,
  pierrePerson,
  pierreX,
  pierreBoltFill,
  pierreBolt,
} from "./pierreDrawings";

// oxlint-disable-next-line eslint/no-restricted-imports -- stands in for the whole package
export * from "lucide-react";

// One arrow around the exact center, so it turns in place while something reloads.
const reloadArrow: IconNodes = [
  ["path", { d: "M13.8 9.55A6 6 0 1 1 13.33 5.25" }],
  ["path", { d: "M13.5 1.5v3.75H9.75" }],
];

export const ActivityIcon = /* @__PURE__ */ lineIcon("lucide-activity", [
  ["path", { d: "M.875 8H4l2-6.5 3.75 13L12 8h3.125" }],
]);
export const AlarmClockIcon = /* @__PURE__ */ lineIcon("lucide-alarm-clock", [
  ["circle", { cx: "8", cy: "8.5", r: "5.875" }],
  ["path", { d: "M8 5.25V8.5L10 10M1 3.5 3.5 1M15 3.5 12.5 1M4 13l-1.75 2M12 13l1.75 2" }],
]);
export const AlarmClockOffIcon = /* @__PURE__ */ lineIcon("lucide-alarm-clock-off", [
  ["path", { d: "M1.5 1.5l13 13" }],
  [
    "path",
    { d: "M5.7 3.2a6 6 0 0 1 7.9 7.85M2.45 6.4a6 6 0 0 0 7.92 7.94M12 1l2.75 2.5M4 13.25l-1.5 2" },
  ],
]);
export const AlertTriangleIcon = /* @__PURE__ */ solidIcon(
  "lucide-triangle-alert",
  pierreTriangleBang,
);
export const AppWindowIcon = /* @__PURE__ */ lineIcon("lucide-app-window", [
  ["rect", { x: "0.75", y: "1.75", width: "14.5", height: "12.5", rx: "2" }],
  ["path", { d: "M.75 5.75h14.5" }],
  ["circle", { cx: "3.25", cy: "3.75", r: "0.7", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "5.75", cy: "3.75", r: "0.7", fill: "currentColor", stroke: "none" }],
]);
export const ArchiveIcon = /* @__PURE__ */ solidIcon("lucide-archive", pierreArchive);
export const ArchiveXIcon = /* @__PURE__ */ lineIcon("lucide-archive-x", [
  ["rect", { x: "1", y: "1.5", width: "14", height: "3.5", rx: "1.25" }],
  ["path", { d: "M2.25 5v7.5a2 2 0 0 0 2 2h7.5a2 2 0 0 0 2-2V5M6 7.75l4 4m0-4-4 4" }],
]);
export { ArchiveXIcon as ArchiveX };
export const ArrowDownIcon = /* @__PURE__ */ solidIcon("lucide-arrow-down", pierreArrowDown);
export const ArrowDownUpIcon = /* @__PURE__ */ solidIcon("lucide-arrow-down-up", pierreArrowUpDown);
export const ArrowLeftIcon = /* @__PURE__ */ solidIcon("lucide-arrow-left", pierreArrowLeft);
export { ArrowLeftIcon as ArrowLeft };
export const ArrowRightIcon = /* @__PURE__ */ solidIcon("lucide-arrow-right", pierreArrowRight);
export { ArrowRightIcon as ArrowRight };
export const ArrowRightLeftIcon = /* @__PURE__ */ solidIcon("lucide-arrow-right-left", pierreSwap);
export const ArrowUpIcon = /* @__PURE__ */ solidIcon("lucide-arrow-up", pierreArrowUp);
export const ArrowUpCircleIcon = /* @__PURE__ */ solidIcon(
  "lucide-circle-arrow-up",
  pierreStatePush,
);
export const ArrowUpDownIcon = /* @__PURE__ */ solidIcon("lucide-arrow-up-down", pierreArrowUpDown);
export const ArrowUpLeftIcon = /* @__PURE__ */ lineIcon("lucide-arrow-up-left", [
  ["path", { d: "M3 9.5V3h6.5M3 3l10 10" }],
]);
export const ArrowUpRightIcon = /* @__PURE__ */ solidIcon(
  "lucide-arrow-up-right",
  pierreArrowUpRight,
);
export { ArrowUpRightIcon as ArrowUpRight };
export const AtSignIcon = /* @__PURE__ */ solidIcon("lucide-at-sign", pierreAt);
export const AudioLinesIcon = /* @__PURE__ */ lineIcon("lucide-audio-lines", [
  ["path", { d: "M1 6.75v2.5m2.8-5.5v8.5M6.6 1v14m2.8-9.75v5.5m2.8-7.75v10M15 6.75v2.5" }],
]);
export const BatteryIcon = /* @__PURE__ */ lineIcon("lucide-battery", [
  ["rect", { x: "0.75", y: "3.5", width: "12", height: "9", rx: "2" }],
  ["path", { d: "M15.25 6.25v3.5" }],
]);
export const BlocksIcon = /* @__PURE__ */ lineIcon("lucide-blocks", [
  [
    "path",
    {
      d: "M6.75 9.25V3.5a1.5 1.5 0 0 0-1.5-1.5H2.5A1.5 1.5 0 0 0 1 3.5v10A1.5 1.5 0 0 0 2.500 15h10a1.500 1.500 0 0 0 1.500-1.500v-2.750a1.500 1.500 0 0 0-1.500-1.500H1M6.750 9.250V15",
    },
  ],
  ["rect", { x: "9.750", y: "1", width: "5.250", height: "5.250", rx: "1.250" }],
]);
export const BookMarkedIcon = /* @__PURE__ */ solidIcon("lucide-book-marked", pierreBookmark);
export const BookOpenIcon = /* @__PURE__ */ solidIcon("lucide-book-open", pierreBookOpen);
export const BookmarkIcon = /* @__PURE__ */ solidIcon("lucide-bookmark", pierreBookmark, {
  filled: pierreBookmarkFill,
});
/** Not one of Lucide's: agents working side by side. */
export const SubagentIcon = /* @__PURE__ */ lineIcon("t3-subagent", [
  ["path", { d: "M1.75 3.5h8.5M5.75 8h8.5M1.75 12.5h6.5" }],
]);
export const BotIcon = /* @__PURE__ */ solidIcon("lucide-bot", pierreAgent);
export { BotIcon as Bot };
export const BoxIcon = /* @__PURE__ */ solidIcon("lucide-box", pierreBox);
export { BoxIcon as Box };
export const BrainIcon = /* @__PURE__ */ lineIcon("lucide-brain", [
  [
    "path",
    {
      d: "M8 3a2.25 2.25 0 0 0-4.5 0v.25a3 3 0 0 0-1.84 4.93A3.18 3.18 0 0 0 3 13.6a2.68 2.68 0 0 0 5-1.35Zm0 0a2.25 2.25 0 0 1 4.5 0v.25a3 3 0 0 1 1.84 4.93A3.18 3.18 0 0 1 13 13.6a2.68 2.68 0 0 1-5-1.35M8 5.25a2.5 2.5 0 0 1-2.5 2.5m2.5-2.5a2.5 2.5 0 0 0 2.5 2.5M3 13.6a2.8 2.8 0 0 1 .75-2.85m9.25 2.85a2.8 2.8 0 0 0-.75-2.85",
    },
  ],
]);
export const BugIcon = /* @__PURE__ */ lineIcon("lucide-bug", [
  ["rect", { x: "3.75", y: "4.5", width: "8.5", height: "10.75", rx: "4.25" }],
  [
    "path",
    {
      d: "M5.5 5V3.25a2.5 2.5 0 0 1 5 0V5M8 10v5M1.5 4.25l.75 1c.51.68 1.3 1.08 2.15 1.08M14.5 4.25l-.75 1c-.51.68-1.3 1.08-2.15 1.08M.75 9.5h3m8.5 0h3M1.25 14.5l.55-.75a3.2 3.2 0 0 1 2.6-1.32M14.75 14.5l-.55-.75a3.2 3.2 0 0 0-2.6-1.32",
    },
  ],
]);
export const BuildingIcon = /* @__PURE__ */ solidIcon("lucide-building", pierreBuilding);
export const CableIcon = /* @__PURE__ */ lineIcon("lucide-cable", [
  [
    "path",
    {
      d: "M1.5 1v1.75m3-1.75v1.75m7 10.5V15m3-1.75V15M3 6.75v5.75a2.5 2.5 0 0 0 5 0v-9a2.5 2.5 0 0 1 5 0v5.75M.75 2.75h4.5v2.5c0 .83-.67 1.5-1.5 1.5h-1.5c-.83 0-1.5-.67-1.5-1.5ZM10.75 13.25h4.5v-2.5c0-.83-.67-1.5-1.5-1.5h-1.5c-.83 0-1.5.67-1.5 1.5Z",
    },
  ],
]);
export const CalendarIcon = /* @__PURE__ */ solidIcon("lucide-calendar", pierreCalendar);
export const CalendarArrowDownIcon = /* @__PURE__ */ lineIcon("lucide-calendar-arrow-down", [
  [
    "path",
    { d: "M6 14.5H3A2 2 0 0 1 1 12.5v-8a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v2M4.5 1v3m7-3v3M1 6.25h14" },
  ],
  ["path", { d: "M11.5 8.5V15m-3-3 3 3 3-3" }],
]);
export const CalendarArrowUpIcon = /* @__PURE__ */ lineIcon("lucide-calendar-arrow-up", [
  [
    "path",
    { d: "M6 14.5H3A2 2 0 0 1 1 12.5v-8a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v2M4.5 1v3m7-3v3M1 6.25h14" },
  ],
  ["path", { d: "M11.5 15V8.5m-3 3 3-3 3 3" }],
]);
export const CalendarClockIcon = /* @__PURE__ */ lineIcon("lucide-calendar-clock", [
  [
    "path",
    { d: "M6 14.5H3A2 2 0 0 1 1 12.5v-8a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v2M4.5 1v3m7-3v3M1 6.25h14" },
  ],
  ["circle", { cx: "11.5", cy: "11.625", r: "3.5" }],
  ["path", { d: "M11.5 10v1.75l1.125.625" }],
]);
export const CalendarDaysIcon = /* @__PURE__ */ solidIcon("lucide-calendar-days", pierreCalendar);
export const CameraIcon = /* @__PURE__ */ lineIcon("lucide-camera", [
  [
    "path",
    {
      d: "M.75 6.25a2 2 0 0 1 2-2H4c.54 0 1.03-.29 1.29-.76l.42-.74c.26-.46.75-.75 1.29-.75h2c.54 0 1.03.29 1.29.75l.42.74c.26.47.75.76 1.29.76h1.25a2 2 0 0 1 2 2V12a2 2 0 0 1-2 2H2.75a2 2 0 0 1-2-2Z",
    },
  ],
  ["circle", { cx: "8", cy: "9", r: "2.5" }],
]);
export { CameraIcon as Camera };
export const ChartNoAxesColumnIcon = /* @__PURE__ */ solidIcon(
  "lucide-chart-no-axes-column",
  pierreBarChart,
);
export const CheckIcon = /* @__PURE__ */ solidIcon("lucide-check", pierreCheck);
export { CheckIcon as Check };
export const CheckCheckIcon = /* @__PURE__ */ solidIcon("lucide-check-check", pierreCheckCheck);
export const CheckCircle2Icon = /* @__PURE__ */ solidIcon("lucide-circle-check", pierreCircleCheck);
export const ChevronDownIcon = /* @__PURE__ */ solidIcon("lucide-chevron-down", pierreChevron);
export { ChevronDownIcon as ChevronDown };
export const ChevronLeftIcon = /* @__PURE__ */ solidIcon("lucide-chevron-left", pierreChevron, {
  rotate: 90,
});
export { ChevronLeftIcon as ChevronLeft };
export const ChevronRightIcon = /* @__PURE__ */ solidIcon("lucide-chevron-right", pierreChevron, {
  rotate: -90,
});
export { ChevronRightIcon as ChevronRight };
export const ChevronUpIcon = /* @__PURE__ */ solidIcon("lucide-chevron-up", pierreChevron, {
  rotate: 180,
});
export const ChevronsDownUpIcon = /* @__PURE__ */ solidIcon(
  "lucide-chevrons-down-up",
  pierreChevronsContract,
);
export const ChevronsLeftRightEllipsisIcon = /* @__PURE__ */ lineIcon(
  "lucide-chevrons-left-right-ellipsis",
  [
    ["path", { d: "M4.5 4.25.75 8l3.75 3.75m7-7.5L15.25 8l-3.75 3.75" }],
    ["circle", { cx: "5.25", cy: "8", r: "0.85", fill: "currentColor", stroke: "none" }],
    ["circle", { cx: "8", cy: "8", r: "0.85", fill: "currentColor", stroke: "none" }],
    ["circle", { cx: "10.75", cy: "8", r: "0.85", fill: "currentColor", stroke: "none" }],
  ],
);
export const ChevronsUpDownIcon = /* @__PURE__ */ solidIcon(
  "lucide-chevrons-up-down",
  pierreChevrons,
);
export const CircleIcon = /* @__PURE__ */ solidIcon("lucide-circle", pierreCircle, {
  filled: pierreCircleFill,
});
export const CircleAlertIcon = /* @__PURE__ */ solidIcon("lucide-circle-alert", pierreCircleBang);
export { CircleAlertIcon as CircleAlert };
export const CircleArrowUpIcon = /* @__PURE__ */ solidIcon(
  "lucide-circle-arrow-up",
  pierreStatePush,
);
export const CircleCheckIcon = /* @__PURE__ */ solidIcon("lucide-circle-check", pierreCircleCheck, {
  filled: pierreCircleCheckFill,
});
export const CircleDashedIcon = /* @__PURE__ */ solidIcon("lucide-circle-dashed", pierreCircleDash);
export const CircleDotIcon = /* @__PURE__ */ lineIcon("lucide-circle-dot", [
  ["circle", { cx: "8", cy: "8", r: "7.125" }],
  ["circle", { cx: "8", cy: "8", r: "2.25", fill: "currentColor", stroke: "none" }],
]);
export const CircleDotDashedIcon = /* @__PURE__ */ lineIcon("lucide-circle-dot-dashed", [
  [
    "circle",
    {
      cx: "8",
      cy: "8",
      r: "7",
      strokeLinecap: "butt",
      strokeDasharray: "2.415 1.25",
      strokeDashoffset: "-.625",
    },
  ],
  ["circle", { cx: "8", cy: "8", r: "2.25", fill: "currentColor", stroke: "none" }],
]);
export const CircleGaugeIcon = /* @__PURE__ */ lineIcon("lucide-circle-gauge", [
  ["path", { d: "M2.45 13.25a7.25 7.25 0 1 1 11.1 0M8 9l4-4.25M3.5 9H4m4-4.5V5" }],
  ["circle", { cx: "8", cy: "9", r: "1.55", fill: "currentColor", stroke: "none" }],
]);
export const CircleHelpIcon = /* @__PURE__ */ solidIcon(
  "lucide-circle-question-mark",
  pierreCircleQuestion,
);
export const CircleSlashIcon = /* @__PURE__ */ solidIcon("lucide-circle-slash", pierreCircleSlash);
export const CircleStopIcon = /* @__PURE__ */ lineIcon("lucide-circle-stop", [
  ["circle", { cx: "8", cy: "8", r: "7.25" }],
  ["rect", { x: "5.5", y: "5.5", width: "5", height: "5", rx: "1" }],
]);
export const CircleXIcon = /* @__PURE__ */ solidIcon("lucide-circle-x", pierreCircleX);
export const ClipboardCopyIcon = /* @__PURE__ */ solidIcon("lucide-clipboard-copy", pierreCopy);
export const ClockIcon = /* @__PURE__ */ solidIcon("lucide-clock", pierreCircleClock);
export const Clock3Icon = /* @__PURE__ */ solidIcon(
  "lucide-clock3 lucide-clock-3",
  pierreCircleClock,
);
export const ClockAlertIcon = /* @__PURE__ */ lineIcon("lucide-clock-alert", [
  ["path", { d: "M14.75 9.875a7 7 0 1 1-4.125-8.375M8 4v4l2.75 1.5M14 1v3.5" }],
  ["circle", { cx: "14", cy: "7", r: "0.875", fill: "currentColor", stroke: "none" }],
]);
export const CloudIcon = /* @__PURE__ */ lineIcon("lucide-cloud", [
  [
    "path",
    { d: "M4.25 12.75a3.5 3.5 0 0 1-.5-6.96A4.625 4.625 0 0 1 12.625 6a3.5 3.5 0 0 1-.875 6.75Z" },
  ],
]);
export const CloudDownloadIcon = /* @__PURE__ */ lineIcon("lucide-cloud-download", [
  [
    "path",
    { d: "M4.25 11.75a3.5 3.5 0 0 1-.5-6.96A4.625 4.625 0 0 1 12.625 5a3.5 3.5 0 0 1-.875 6.75" },
  ],
  ["path", { d: "M8 7.5V15m-2.625-2.625L8 15l2.625-2.625" }],
]);
export const CloudOffIcon = /* @__PURE__ */ lineIcon("lucide-cloud-off", [
  ["path", { d: "M1.5 1.5l13 13" }],
  [
    "path",
    { d: "M6 3A4.62 4.62 0 0 1 12.63 6a3.5 3.5 0 0 1 1.85 5.6M3 5.96a3.5 3.5 0 0 0 1.25 6.79h5.5" },
  ],
]);
export const CloudUploadIcon = /* @__PURE__ */ lineIcon("lucide-cloud-upload", [
  [
    "path",
    { d: "M4.25 11.75a3.5 3.5 0 0 1-.5-6.96A4.625 4.625 0 0 1 12.625 5a3.5 3.5 0 0 1-.875 6.75" },
  ],
  ["path", { d: "M8 15V7.5m-2.625 2.625L8 7.5l2.625 2.625" }],
]);
export const CodeIcon = /* @__PURE__ */ solidIcon("lucide-code", pierreCode);
export const Code2Icon = /* @__PURE__ */ solidIcon("lucide-code-xml", pierreCode);
export const CodeXmlIcon = /* @__PURE__ */ solidIcon("lucide-code-xml", pierreCode);
export const Columns2Icon = /* @__PURE__ */ solidIcon(
  "lucide-columns2 lucide-columns-2",
  pierreDiffSplit,
);
export const CopyIcon = /* @__PURE__ */ solidIcon("lucide-copy", pierreCopy);
export const CornerLeftUpIcon = /* @__PURE__ */ lineIcon("lucide-corner-left-up", [
  ["path", { d: "M1.5 6 6 1.5 10.5 6M6 1.75v9.5c0 1.8 1.45 3.25 3.25 3.25h5.25" }],
]);
export const CornerUpRightIcon = /* @__PURE__ */ lineIcon("lucide-corner-up-right", [
  ["path", { d: "M10 1.5 14.5 6 10 10.5M14.25 6h-9.5A3.25 3.25 0 0 0 1.5 9.25v5.25" }],
]);
export const CpuIcon = /* @__PURE__ */ lineIcon("lucide-cpu", [
  ["rect", { x: "2.75", y: "2.75", width: "10.5", height: "10.5", rx: "2" }],
  ["rect", { x: "5.5", y: "5.5", width: "5", height: "5", rx: "1" }],
  [
    "path",
    {
      d: "M5 .75v2M8 .75v2M11 .75v2M5 13.25v2M8 13.25v2M11 13.25v2M.75 5h2m-2 3h2m-2 3h2m10.5-6h2m-2 3h2m-2 3h2",
    },
  ],
]);
export const DatabaseIcon = /* @__PURE__ */ lineIcon("lucide-database", [
  [
    "path",
    {
      d: "M2 3.5v9c0 1.52 2.69 2.75 6 2.75s6-1.23 6-2.75v-9M2 8c0 1.52 2.69 2.75 6 2.75s6-1.23 6-2.75",
    },
  ],
  ["ellipse", { cx: "8", cy: "3.5", rx: "6", ry: "2.75" }],
]);
export const DownloadIcon = /* @__PURE__ */ solidIcon("lucide-download", pierreArrowTrayDown);
export const EllipsisIcon = /* @__PURE__ */ lineIcon("lucide-ellipsis", [
  ["circle", { cx: "2.5", cy: "8", r: "1.375", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "8", cy: "8", r: "1.375", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "13.5", cy: "8", r: "1.375", fill: "currentColor", stroke: "none" }],
]);
export const EllipsisVerticalIcon = /* @__PURE__ */ lineIcon("lucide-ellipsis-vertical", [
  ["circle", { cx: "8", cy: "2.5", r: "1.375", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "8", cy: "8", r: "1.375", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "8", cy: "13.5", r: "1.375", fill: "currentColor", stroke: "none" }],
]);
export const EraserIcon = /* @__PURE__ */ lineIcon("lucide-eraser", [
  [
    "path",
    {
      d: "M5.75 14.25h-1a1.5 1.5 0 0 1-1.06-.44l-2.5-2.5a1.5 1.5 0 0 1 0-2.12L8.5 1.88a1.5 1.5 0 0 1 2.12 0l4 4a1.5 1.5 0 0 1 0 2.12l-6.25 6.25M3.13 7.25l6.12 6.12M5.5 14.25h9.75",
    },
  ],
]);
export const ExternalLinkIcon = /* @__PURE__ */ solidIcon(
  "lucide-external-link",
  pierreArrowUpRight,
);
export { ExternalLinkIcon as ExternalLink };
export const EyeIcon = /* @__PURE__ */ solidIcon("lucide-eye", pierreEye, {
  filled: pierreEyeFill,
});
export const EyeOffIcon = /* @__PURE__ */ solidIcon("lucide-eye-off", pierreEyeSlash);
export const FileIcon = /* @__PURE__ */ solidIcon("lucide-file", pierreFile);
export const FileCode2Icon = /* @__PURE__ */ solidIcon("lucide-file-code-corner", pierreFileCode);
export const FileDiffIcon = /* @__PURE__ */ solidIcon("lucide-file-diff", pierreSquircleDiffstat);
export { FileDiffIcon as FileDiff };
export const FileJsonIcon = /* @__PURE__ */ solidIcon("lucide-file-braces", pierreFileCode);
export const FileSearchIcon = /* @__PURE__ */ lineIcon("lucide-file-search", [
  [
    "path",
    {
      d: "M4.875 14.875H3.5a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2h6L14 5.5M9.5 1v2a2.5 2.5 0 0 0 2.5 2.5h2",
    },
  ],
  ["circle", { cx: "10", cy: "10", r: "3.125" }],
  ["path", { d: "m12.25 12.25 2.875 2.875" }],
]);
export const FileSpreadsheetIcon = /* @__PURE__ */ solidIcon(
  "lucide-file-spreadsheet",
  pierreFileSpreadsheet,
);
export const FileTextIcon = /* @__PURE__ */ solidIcon("lucide-file-text", pierreFileText);
export const FilesIcon = /* @__PURE__ */ lineIcon("lucide-files", [
  [
    "path",
    {
      d: "M6.5 1h4.25L15 5.25V10a2 2 0 0 1-2 2H6.5a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2Zm4.25 0v2.25a2 2 0 0 0 2 2H15M1 4v9a2 2 0 0 0 2 2h8",
    },
  ],
]);
export { FilesIcon as Files };
export const FilmIcon = /* @__PURE__ */ lineIcon("lucide-film", [
  ["rect", { x: "1", y: "1", width: "14", height: "14", rx: "2" }],
  ["path", { d: "M4.5 1v14m7-14v14M1 8h14M1 4.5h3.5m7 0H15M1 11.5h3.5m7 0H15" }],
]);
export const FingerprintPatternIcon = /* @__PURE__ */ lineIcon("lucide-fingerprint-pattern", [
  [
    "path",
    {
      d: "M1.25 8A6.75 6.75 0 0 1 13.5 4.1M14.75 7.25c0 2.3-.22 4-.62 5.5M1 10.75l-.25 1M3.25 14.25c.71-1.7 1.25-4 1.25-6.25a3.5 3.5 0 0 1 7 0M11.25 10.75c-.22 1.52-.57 2.94-1.12 4.25M8 8c0 2.55-.48 5.01-1.38 7.25",
    },
  ],
]);
export const FlaskConicalIcon = /* @__PURE__ */ lineIcon("lucide-flask-conical", [
  [
    "path",
    {
      d: "M5 1h6M6 1v4.4c0 .39-.11.77-.32 1.1l-4.02 6.33A1.41 1.41 0 0 0 2.85 15h10.3a1.41 1.41 0 0 0 1.19-2.17L10.32 6.5A2.05 2.05 0 0 1 10 5.4V1M4.1 9h7.8",
    },
  ],
]);
export const FlaskConicalOffIcon = /* @__PURE__ */ lineIcon("lucide-flask-conical-off", [
  ["path", { d: "M1.5 1.5l13 13" }],
  [
    "path",
    {
      d: "M5 1h6m-1 0v4.4c0 .39.11.77.32 1.1l1.23 1.93M5 7.58l-3.34 5.25A1.41 1.41 0 0 0 2.85 15H12M4.1 9h2.15",
    },
  ],
]);
export const FoldVerticalIcon = /* @__PURE__ */ solidIcon(
  "lucide-fold-vertical",
  pierreArrowsRowCollapse,
);
export const FolderIcon = /* @__PURE__ */ solidIcon("lucide-folder", pierreFolder, {
  filled: pierreFolderFill,
});
export const FolderClosedIcon = /* @__PURE__ */ solidIcon("lucide-folder-closed", pierreFolder);
export const FolderCodeIcon = /* @__PURE__ */ solidIcon("lucide-folder-code", pierreFolderCode);
export const FolderGitIcon = /* @__PURE__ */ lineIcon("lucide-folder-git", [
  [
    "path",
    {
      d: "M13 14.5H3a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h1.5C6 1.5 6.5 3 8.25 3H13a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2Z",
    },
  ],
  ["circle", { cx: "5.25", cy: "10.75", r: "1.375" }],
  ["circle", { cx: "10.75", cy: "6.875", r: "1.375" }],
  ["path", { d: "M5.25 9.375V6m1.375 4.75H8.5a2.25 2.25 0 0 0 2.25-2.25v-.25" }],
]);
export const FolderGit2Icon = /* @__PURE__ */ lineIcon("lucide-folder-git2 lucide-folder-git-2", [
  [
    "path",
    { d: "M15 6.25V5a2 2 0 0 0-2-2H8.25C6.5 3 6 1.5 4.5 1.5H3a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2.5" },
  ],
  ["circle", { cx: "8.5", cy: "8.5", r: "1.5" }],
  ["circle", { cx: "13.5", cy: "13", r: "1.5" }],
  ["path", { d: "M10 8.5h1.5a2 2 0 0 1 2 2v1M8.5 10v4.5" }],
]);
export const FolderOpenIcon = /* @__PURE__ */ solidIcon("lucide-folder-open", pierreFolderOpen);
export const FolderPlusIcon = /* @__PURE__ */ solidIcon(
  "lucide-folder-plus",
  pierreFolderBadgePlus,
);
export const FolderSearchIcon = /* @__PURE__ */ lineIcon("lucide-folder-search", [
  [
    "path",
    {
      d: "M15 6.25V5a2 2 0 0 0-2-2H8.25C6.5 3 6 1.5 4.5 1.5H3a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2.5M12.25 12.25l2.75 2.75",
    },
  ],
  ["circle", { cx: "10", cy: "10", r: "3.25" }],
]);
export const FolderTreeIcon = /* @__PURE__ */ solidIcon("lucide-folder-tree", pierreFileTree);
export { FolderTreeIcon as FolderTree };
export const FolderXIcon = /* @__PURE__ */ lineIcon("lucide-folder-x", [
  [
    "path",
    {
      d: "M15 6.25V5a2 2 0 0 0-2-2H8.25C6.5 3 6 1.5 4.5 1.5H3a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2.5M8.75 8.5 14.5 14.25M14.5 8.5l-5.75 5.75",
    },
  ],
]);
export const GaugeIcon = /* @__PURE__ */ lineIcon("lucide-gauge", [
  ["path", { d: "M2.45 13.25a7.25 7.25 0 1 1 11.1 0M8 9l4-4.25M3.5 9H4m4-4.5V5" }],
  ["circle", { cx: "8", cy: "9", r: "1.55", fill: "currentColor", stroke: "none" }],
]);
export const GiftIcon = /* @__PURE__ */ lineIcon("lucide-gift", [
  ["rect", { x: "0.875", y: "4.375", width: "14.25", height: "3.5", rx: "1" }],
  ["path", { d: "M2.375 7.875v5.25a2 2 0 0 0 2 2h7.25a2 2 0 0 0 2-2v-5.25M8 4.375v10.75" }],
  [
    "path",
    {
      d: "M8 4.375C7.25 2.25 6.125 0.875 4.75 0.875a1.75 1.75 0 0 0 0 3.5M8 4.375C8.75 2.25 9.875 0.875 11.25 0.875a1.75 1.75 0 0 1 0 3.5",
    },
  ],
]);
export const GitBranchIcon = /* @__PURE__ */ solidIcon("lucide-git-branch", pierreBranch);
export const GitBranchPlusIcon = /* @__PURE__ */ lineIcon("lucide-git-branch-plus", [
  ["circle", { cx: "3", cy: "13", r: "2" }],
  ["circle", { cx: "12.75", cy: "3", r: "2" }],
  [
    "path",
    {
      d: "M3 11V1M5 12.5c1.75 0 3-1.5 3-3.375 0-3.25 4.75-1.25 4.75-4.125M12.75 10.25v4.5m-2.25-2.25H15",
    },
  ],
]);
export const GitCommitIcon = /* @__PURE__ */ solidIcon(
  "lucide-git-commit-horizontal",
  pierreCommit,
);
export const GitCommitHorizontalIcon = /* @__PURE__ */ solidIcon(
  "lucide-git-commit-horizontal",
  pierreCommit,
);
export const GitForkIcon = /* @__PURE__ */ lineIcon("lucide-git-fork", [
  ["circle", { cx: "3", cy: "3", r: "2" }],
  ["circle", { cx: "13", cy: "3", r: "2" }],
  ["circle", { cx: "8", cy: "13", r: "2" }],
  ["path", { d: "M3 5v.5A2.5 2.5 0 0 0 5.5 8h5A2.5 2.5 0 0 0 13 5.5V5M8 8v3" }],
]);
export const GitMergeIcon = /* @__PURE__ */ solidIcon("lucide-git-merge", pierreMerge);
export const GitPullRequestArrowIcon = /* @__PURE__ */ lineIcon("lucide-git-pull-request-arrow", [
  ["circle", { cx: "3", cy: "3", r: "2" }],
  ["circle", { cx: "3", cy: "13", r: "2" }],
  ["path", { d: "M3 5v6" }],
  ["circle", { cx: "13", cy: "13", r: "2" }],
  ["path", { d: "M13 11V6.25a3 3 0 0 0-3-3H7.5M9.75 1 7.5 3.25 9.75 5.5" }],
]);
export const GitPullRequestClosedIcon = /* @__PURE__ */ lineIcon("lucide-git-pull-request-closed", [
  ["circle", { cx: "3", cy: "3", r: "2" }],
  ["circle", { cx: "3", cy: "13", r: "2" }],
  ["circle", { cx: "13", cy: "13", r: "2" }],
  ["path", { d: "M3 5v6m10 0V8m-2.25-6.75 4.5 4.5m0-4.5-4.5 4.5" }],
]);
export const GitPullRequestDraftIcon = /* @__PURE__ */ lineIcon("lucide-git-pull-request-draft", [
  ["circle", { cx: "3", cy: "3", r: "2" }],
  ["circle", { cx: "3", cy: "13", r: "2" }],
  ["path", { d: "M3 5v6" }],
  ["circle", { cx: "13", cy: "13", r: "2" }],
  ["circle", { cx: "13", cy: "3", r: "1", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "13", cy: "6.5", r: "1", fill: "currentColor", stroke: "none" }],
]);
export const GlobeIcon = /* @__PURE__ */ solidIcon("lucide-globe", pierreGlobe);
export { GlobeIcon as Globe };
export const Globe2Icon = /* @__PURE__ */ solidIcon("lucide-earth", pierreGlobeLines);
export { Globe2Icon as Globe2 };
export const GripVerticalIcon = /* @__PURE__ */ lineIcon("lucide-grip-vertical", [
  ["circle", { cx: "5.5", cy: "3", r: "1.25", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "10.5", cy: "3", r: "1.25", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "5.5", cy: "8", r: "1.25", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "10.5", cy: "8", r: "1.25", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "5.5", cy: "13", r: "1.25", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "10.5", cy: "13", r: "1.25", fill: "currentColor", stroke: "none" }],
]);
export const HammerIcon = /* @__PURE__ */ lineIcon("lucide-hammer", [
  [
    "path",
    {
      d: "M7.75 6.5 1.46 12.79a1.42 1.42 0 0 0 2 2L9.75 8.5M5.25 1.25h2.6c1.45 0 2.84.58 3.87 1.6l.57.57c.46.46.71 1.08.71 1.73 0 .44.18.86.49 1.17L15 7.83l-2.67 2.67-1.51-1.51c-.31-.31-.73-.49-1.17-.49H9L7.75 7.25v-1.1a5.5 5.5 0 0 0-1.61-3.9Z",
    },
  ],
]);
export const HardDriveIcon = /* @__PURE__ */ lineIcon("lucide-hard-drive", [
  ["rect", { x: "1", y: "8.25", width: "14", height: "5.75", rx: "2" }],
  ["path", { d: "m1.125 9.5 2-6A2 2 0 0 1 5 2.125h6A2 2 0 0 1 12.875 3.5l2 6" }],
  ["circle", { cx: "11.75", cy: "11.125", r: "0.875", fill: "currentColor", stroke: "none" }],
]);
export const HashIcon = /* @__PURE__ */ solidIcon("lucide-hash", pierreHash);
export const HeadphonesIcon = /* @__PURE__ */ lineIcon("lucide-headphones", [
  [
    "path",
    {
      d: "M1.25 11.75V8a6.75 6.75 0 1 1 13.5 0v3.75M1.25 9h2.5c.69 0 1.25.56 1.25 1.25v3.25c0 .69-.56 1.25-1.25 1.25a2.5 2.5 0 0 1-2.5-2.5ZM14.75 9h-2.5c-.69 0-1.25.56-1.25 1.25v3.25c0 .69.56 1.25 1.25 1.25a2.5 2.5 0 0 0 2.5-2.5Z",
    },
  ],
]);
export const HistoryIcon = /* @__PURE__ */ solidIcon("lucide-history", pierreClockArrow);
export { HistoryIcon as History };
export const HomeIcon = /* @__PURE__ */ solidIcon("lucide-house", pierreHome);
export { HomeIcon as Home };
export const HourglassIcon = /* @__PURE__ */ lineIcon("lucide-hourglass", [
  [
    "path",
    {
      d: "M2.5 1h11m-11 14h11M3.5 1v1.5c0 1.22.53 2.38 1.46 3.18L7.65 8l-2.69 2.32A4.2 4.2 0 0 0 3.5 13.5V15m9-14v1.5c0 1.22-.53 2.38-1.46 3.18L8.35 8l2.69 2.32a4.2 4.2 0 0 1 1.46 3.18V15",
    },
  ],
]);
export const ImageIcon = /* @__PURE__ */ solidIcon("lucide-image", pierreImage);
export const ImageOffIcon = /* @__PURE__ */ lineIcon("lucide-image-off", [
  [
    "path",
    {
      d: "M1.500 1.500l13 13M5.500 1.750h6.750a2 2 0 0 1 2 2v6.750M1.750 4.250v8a2 2 0 0 0 2 2h8.500M1.750 11.500 5 8.250l5.750 6",
    },
  ],
]);
export const InboxIcon = /* @__PURE__ */ solidIcon("lucide-inbox", pierreInbox);
export const InfoIcon = /* @__PURE__ */ solidIcon("lucide-info", pierreCircleInfo);
export const KeyRoundIcon = /* @__PURE__ */ solidIcon("lucide-key-round", pierreKey);
export const KeyboardIcon = /* @__PURE__ */ lineIcon("lucide-keyboard", [
  ["rect", { x: "0.75", y: "2.5", width: "14.5", height: "11", rx: "2" }],
  ["path", { d: "M5 10.75h6" }],
  ["circle", { cx: "3.5", cy: "5.25", r: "0.78", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "6.5", cy: "5.25", r: "0.78", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "9.5", cy: "5.25", r: "0.78", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "12.5", cy: "5.25", r: "0.78", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "3.5", cy: "8", r: "0.78", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "6.5", cy: "8", r: "0.78", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "9.5", cy: "8", r: "0.78", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "12.5", cy: "8", r: "0.78", fill: "currentColor", stroke: "none" }],
]);
export { KeyboardIcon as Keyboard };
export const LanguagesIcon = /* @__PURE__ */ lineIcon("lucide-languages", [
  [
    "path",
    {
      d: "M1 3.25h8.75M5.25.75v2.5m2.75.25C7.58 7.22 4.48 10.06 1.25 11M3.25 6c.57 1.55 1.86 2.97 3.5 3.75m1 5.25 3.28-8.2a.5.5 0 0 1 .94 0l3.28 8.2m-6.3-3h5.1",
    },
  ],
]);
export const LaptopIcon = /* @__PURE__ */ lineIcon("lucide-laptop", [
  [
    "path",
    {
      d: "M2.25 11.25v-7.5a1.75 1.75 0 0 1 1.75-1.75h8a1.75 1.75 0 0 1 1.75 1.75v7.5M.75 11.25h14.5v.5A2.25 2.25 0 0 1 13 14H3a2.25 2.25 0 0 1-2.25-2.25Z",
    },
  ],
]);
export const LayersIcon = /* @__PURE__ */ lineIcon("lucide-layers", [
  [
    "path",
    {
      d: "M7.1 1.29a2 2 0 0 1 1.8 0l6.01 3.01a.62.62 0 0 1 0 1.1L8.9 8.41a2 2 0 0 1-1.8 0L1.09 5.4a.62.62 0 0 1 0-1.1ZM.95 8l6.15 3.08a2 2 0 0 0 1.8 0L15.05 8M.95 11.2l6.15 3.08a2 2 0 0 0 1.8 0l6.15-3.08",
    },
  ],
]);
export const LayoutGridIcon = /* @__PURE__ */ lineIcon("lucide-layout-grid", [
  ["rect", { x: "1", y: "1", width: "5.75", height: "5.75", rx: "1.5" }],
  ["rect", { x: "9.25", y: "1", width: "5.75", height: "5.75", rx: "1.5" }],
  ["rect", { x: "1", y: "9.25", width: "5.75", height: "5.75", rx: "1.5" }],
  ["rect", { x: "9.25", y: "9.25", width: "5.75", height: "5.75", rx: "1.5" }],
]);
export const LightbulbIcon = /* @__PURE__ */ solidIcon("lucide-lightbulb", pierreBulb);
export const LinkIcon = /* @__PURE__ */ solidIcon("lucide-link", pierreLink);
export const Link2Icon = /* @__PURE__ */ solidIcon("lucide-link2 lucide-link-2", pierreLink);
export { Link2Icon as Link2 };
export const Link2OffIcon = /* @__PURE__ */ solidIcon(
  "lucide-link2-off lucide-link-2-off",
  pierreUnlink,
);
export const ListChecksIcon = /* @__PURE__ */ solidIcon("lucide-list-checks", pierreListCheck);
export const ListFilterIcon = /* @__PURE__ */ solidIcon("lucide-list-filter", pierreFilter);
export const ListPlusIcon = /* @__PURE__ */ lineIcon("lucide-list-plus", [
  ["path", { d: "M1 3h14M1 8h7M1 13h7M12 8.5v6M9 11.5h6" }],
]);
export const ListTodoIcon = /* @__PURE__ */ solidIcon("lucide-list-todo", pierreListCheck);
export const ListTreeIcon = /* @__PURE__ */ lineIcon("lucide-list-tree", [
  ["path", { d: "M1 2h9M2.5 5v6.5a2 2 0 0 0 2 2H6M2.5 5.5a2 2 0 0 0 2 2H6m3 0h6m-6 6h6" }],
]);
export const LoaderCircleIcon = /* @__PURE__ */ solidIcon("lucide-loader-circle", pierreLoader);
export const LockIcon = /* @__PURE__ */ solidIcon("lucide-lock", pierreLock);
export const LockOpenIcon = /* @__PURE__ */ solidIcon("lucide-lock-open", pierreUnlock);
export const LogInIcon = /* @__PURE__ */ solidIcon("lucide-log-in", pierreArrowTrayIn);
export const MailIcon = /* @__PURE__ */ solidIcon("lucide-mail", pierreEnvelope);
export const MailOpenIcon = /* @__PURE__ */ lineIcon("lucide-mail-open", [
  [
    "path",
    {
      d: "M.75 7a2 2 0 0 1 .85-1.64l5.25-3.69a2 2 0 0 1 2.3 0l5.25 3.69c.53.37.85.98.85 1.64v5.75a2 2 0 0 1-2 2H2.75a2 2 0 0 1-2-2Zm.25-.75 5.93 3.8a2 2 0 0 0 2.14 0L15 6.25",
    },
  ],
]);
export const MaximizeIcon = /* @__PURE__ */ solidIcon("lucide-maximize", pierreArrows);
export { MaximizeIcon as Maximize };
export const Maximize2Icon = /* @__PURE__ */ solidIcon(
  "lucide-maximize2 lucide-maximize-2",
  pierreArrows,
);
export const MemoryStickIcon = /* @__PURE__ */ lineIcon("lucide-memory-stick", [
  [
    "path",
    {
      d: "M.75 4.25c0-.97.78-1.75 1.75-1.75h11c.97 0 1.75.78 1.75 1.75v6.5H.75ZM2.5 10.75v2.75m2.75-2.75v2.75M8 10.75v2.75m2.75-2.75v2.75m2.75-2.75v2.75M4.5 5.5v2.25M8 5.5v2.25m3.5-2.25v2.25",
    },
  ],
]);
export const MessageCircleIcon = /* @__PURE__ */ solidIcon("lucide-message-circle", pierreComment);
export { MessageCircleIcon as MessageCircle };
export const MessageCircleQuestionIcon = /* @__PURE__ */ lineIcon(
  "lucide-message-circle-question-mark",
  [
    ["path", { d: "M8 15H1l2.125-2A7 7 0 1 1 8 15Z" }],
    [
      "path",
      {
        d: "M6.125 5.75C6.125 4.625 7 4.125 8 4.125c1.25 0 1.875.625 1.875 1.625C9.875 7.375 8 7.25 8 8.625",
      },
    ],
    ["circle", { cx: "8", cy: "11", r: "0.875", fill: "currentColor", stroke: "none" }],
  ],
);
export const MessageCircleQuestionMarkIcon = /* @__PURE__ */ lineIcon(
  "lucide-message-circle-question-mark",
  [
    ["path", { d: "M8 15H1l2.125-2A7 7 0 1 1 8 15Z" }],
    [
      "path",
      {
        d: "M6.125 5.75C6.125 4.625 7 4.125 8 4.125c1.25 0 1.875.625 1.875 1.625C9.875 7.375 8 7.25 8 8.625",
      },
    ],
    ["circle", { cx: "8", cy: "11", r: "0.875", fill: "currentColor", stroke: "none" }],
  ],
);
export const MessageSquareIcon = /* @__PURE__ */ solidIcon("lucide-message-square", pierreComment, {
  filled: pierreCommentFill,
});
export const MessageSquareDashedIcon = /* @__PURE__ */ lineIcon("lucide-message-square-dashed", [
  [
    "path",
    {
      d: "M1.25 4a3 3 0 0 1 3-3M7 1h2m2.75 0a3 3 0 0 1 3 3m0 2.5v1.75m0 2.5a3 3 0 0 1-3 2.5M9 13.25H6.25L1.25 15V11m0-2.75V6.5",
    },
  ],
]);
export const MessageSquareOffIcon = /* @__PURE__ */ lineIcon("lucide-message-square-off", [
  ["path", { d: "M1.5 1.5l13 13" }],
  ["path", { d: "M4.5 1.5h8A2.5 2.5 0 0 1 15 4v6c0 .47-.13.91-.36 1.29M1 4.5V15l4-2.5h4.5" }],
]);
export const MessageSquarePlusIcon = /* @__PURE__ */ solidIcon(
  "lucide-message-square-plus",
  pierreCommentPlus,
);
export const MessageSquareShareIcon = /* @__PURE__ */ lineIcon("lucide-message-square-share", [
  [
    "path",
    {
      d: "M14.500 8.500v1.750a2 2 0 0 1-2 2H7.250L3.750 15v-2.750H3.500a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2H8M11 1.250h3.750V5M14.500 1.500 9.750 6.250",
    },
  ],
]);
export const MessageSquareTextIcon = /* @__PURE__ */ lineIcon("lucide-message-square-text", [
  [
    "path",
    { d: "M1 4a2.5 2.5 0 0 1 2.5-2.5h9A2.5 2.5 0 0 1 15 4v6a2.5 2.5 0 0 1-2.5 2.5H5L1 15Z" },
  ],
  ["path", { d: "M4.75 5.25h6.5M4.75 8.75h4.5" }],
]);
export const MessageSquareWarningIcon = /* @__PURE__ */ lineIcon("lucide-message-square-warning", [
  [
    "path",
    { d: "M1 4a2.5 2.5 0 0 1 2.5-2.5h9A2.5 2.5 0 0 1 15 4v6a2.5 2.5 0 0 1-2.5 2.5H5L1 15Z" },
  ],
  ["path", { d: "M8 4.25v3" }],
  ["circle", { cx: "8", cy: "9.875", r: "0.875", fill: "currentColor", stroke: "none" }],
]);
export const MessagesSquareIcon = /* @__PURE__ */ lineIcon("lucide-messages-square", [
  [
    "path",
    {
      d: "M1 3.25A2.25 2.25 0 0 1 3.25 1h6A2.25 2.25 0 0 1 11.5 3.25V7a2.25 2.25 0 0 1-2.25 2.25h-5L1 11.5ZM15 5.5v9.625l-3.375-2.25H7A2 2 0 0 1 5.5 12",
    },
  ],
]);
export { MessagesSquareIcon as MessagesSquare };
export const MicIcon = /* @__PURE__ */ solidIcon("lucide-mic", pierreMic, {
  filled: pierreMicFill,
});
export const MicOffIcon = /* @__PURE__ */ solidIcon("lucide-mic-off", pierreMicSlash);
export const Minimize2Icon = /* @__PURE__ */ solidIcon(
  "lucide-minimize2 lucide-minimize-2",
  pierreArrowsContract,
);
export const MinusIcon = /* @__PURE__ */ solidIcon("lucide-minus", pierreMinus);
export { MinusIcon as Minus };
export const MonitorIcon = /* @__PURE__ */ lineIcon("lucide-monitor", [
  ["rect", { x: "0.75", y: "1.75", width: "14.5", height: "10", rx: "2" }],
  ["path", { d: "M8 11.75v2.5m-3.25 0h6.5" }],
]);
export const MonitorSmartphoneIcon = /* @__PURE__ */ lineIcon("lucide-monitor-smartphone", [
  [
    "path",
    {
      d: "M12.75 3.25c0-.97-.78-1.75-1.75-1.75H2.5c-.97 0-1.75.78-1.75 1.75v6c0 .97.78 1.75 1.75 1.75h4.25m-1.5 0v2.75M3 13.75h3.75",
    },
  ],
  ["rect", { x: "9.25", y: "5.5", width: "6", height: "9.5", rx: "1.5" }],
  ["path", { d: "M12 12.75h.5" }],
]);
export const MonitorUpIcon = /* @__PURE__ */ lineIcon("lucide-monitor-up", [
  ["rect", { x: "0.75", y: "1.75", width: "14.5", height: "10", rx: "2" }],
  ["path", { d: "M8 11.75v2.5m-3.25 0h6.5" }],
  ["path", { d: "M8 9.25v-5m-2.5 2.5L8 4.25l2.5 2.5" }],
]);
export const MoonIcon = /* @__PURE__ */ solidIcon("lucide-moon", pierreColorModeDark);
export const MoreHorizontalIcon = /* @__PURE__ */ lineIcon("lucide-ellipsis", [
  ["circle", { cx: "2.5", cy: "8", r: "1.375", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "8", cy: "8", r: "1.375", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "13.5", cy: "8", r: "1.375", fill: "currentColor", stroke: "none" }],
]);
export { MoreHorizontalIcon as MoreHorizontal };
export const MoreVerticalIcon = /* @__PURE__ */ lineIcon("lucide-ellipsis-vertical", [
  ["circle", { cx: "8", cy: "2.5", r: "1.375", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "8", cy: "8", r: "1.375", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "8", cy: "13.5", r: "1.375", fill: "currentColor", stroke: "none" }],
]);
export { MoreVerticalIcon as MoreVertical };
export const MousePointer2Icon = /* @__PURE__ */ solidIcon(
  "lucide-mouse-pointer2 lucide-mouse-pointer-2",
  pierreCursor,
);
export { MousePointer2Icon as MousePointer2 };
export const MousePointerClickIcon = /* @__PURE__ */ solidIcon(
  "lucide-mouse-pointer-click",
  pierreCursor,
);
export { MousePointerClickIcon as MousePointerClick };
export const MoveUpRightIcon = /* @__PURE__ */ solidIcon(
  "lucide-move-up-right",
  pierreArrowUpRight,
);
export const OctagonAlertIcon = /* @__PURE__ */ lineIcon("lucide-octagon-alert", [
  ["path", { d: "M5 1h6l4 4v6l-4 4H5l-4-4V5Z" }],
  ["path", { d: "M8 4.25V8.5" }],
  ["circle", { cx: "8", cy: "11.5", r: "1", fill: "currentColor", stroke: "none" }],
]);
export const OctagonXIcon = /* @__PURE__ */ lineIcon("lucide-octagon-x", [
  ["path", { d: "M5 1h6l4 4v6l-4 4H5l-4-4V5Z" }],
  ["path", { d: "M5.5 5.5l5 5m0-5-5 5" }],
]);
export const PackageIcon = /* @__PURE__ */ solidIcon("lucide-package", pierreBox);
export const PackageOpenIcon = /* @__PURE__ */ solidIcon("lucide-package-open", pierreBox);
export const PackagePlusIcon = /* @__PURE__ */ lineIcon("lucide-package-plus", [
  [
    "path",
    {
      d: "M8 15 1.5 12V4.25L8 1l6.5 3.25v3M1.5 4.25 8 7.5l6.5-3.25M8 7.5V15M5 2.5l6.5 3.25M12.5 9.75v5.5M9.75 12.5h5.5",
    },
  ],
]);
export const PaintbrushIcon = /* @__PURE__ */ lineIcon("lucide-paintbrush", [
  [
    "path",
    {
      d: "M5.15 4.9 6.3 3.75a1.8 1.8 0 0 1 2.55 0l.77.77 3.2-3.2a1.33 1.33 0 1 1 1.88 1.88l-3.2 3.2.77.77a1.8 1.8 0 0 1 0 2.55l-1.15 1.15ZM5.6 5.35A7.4 7.4 0 0 1 .85 8.4l5.72 6.64c1.43-.76 3.4-2.76 4.1-4.62M3 10.9l5.78 1.85",
    },
  ],
]);
export const PaletteIcon = /* @__PURE__ */ lineIcon("lucide-palette", [
  [
    "path",
    {
      d: "M8 .75a7.25 7.25 0 0 0 0 14.5c1.2 0 1.93-1.31 1.29-2.33l-.37-.6c-.68-1.1.11-2.57 1.42-2.57H12a3.25 3.25 0 0 0 3.25-3.25C15.25 3.41 11.68.75 8 .75Z",
    },
  ],
  ["circle", { cx: "4", cy: "9", r: "1", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "5", cy: "5", r: "1", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "8.75", cy: "3.75", r: "1", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "12", cy: "6", r: "1", fill: "currentColor", stroke: "none" }],
]);
export const PanelBottomIcon = /* @__PURE__ */ lineIcon("lucide-panel-bottom", [
  [
    "path",
    {
      d: "M.75 8V3.75a2 2 0 0 1 2-2h10.5a2 2 0 0 1 2 2V8ZM.75 10.5h14.5v1.75a2 2 0 0 1-2 2H2.75a2 2 0 0 1-2-2Z",
    },
  ],
]);
export const PanelLeftIcon = /* @__PURE__ */ solidIcon("lucide-panel-left", pierreSidebarLeft);
export const PanelLeftCloseIcon = /* @__PURE__ */ solidIcon(
  "lucide-panel-left-close",
  pierreArrowBarLeft,
);
export const PanelRightIcon = /* @__PURE__ */ solidIcon("lucide-panel-right", pierreSidebarRight);
export const PanelsTopLeftIcon = /* @__PURE__ */ solidIcon(
  "lucide-panels-top-left",
  pierreSidebarLeft,
);
export const PaperclipIcon = /* @__PURE__ */ solidIcon("lucide-paperclip", pierrePaperclip);
export const PauseIcon = /* @__PURE__ */ lineIcon("lucide-pause", [
  ["rect", { x: "2.75", y: "1.5", width: "3.5", height: "13", rx: "1" }],
  ["rect", { x: "9.75", y: "1.5", width: "3.5", height: "13", rx: "1" }],
]);
export const PenLineIcon = /* @__PURE__ */ solidIcon("lucide-pen-line", pierrePencil);
export const PencilIcon = /* @__PURE__ */ solidIcon("lucide-pencil", pierrePencil);
export const PictureInPicture2Icon = /* @__PURE__ */ lineIcon(
  "lucide-picture-in-picture2 lucide-picture-in-picture-2",
  [
    ["rect", { x: "0.75", y: "1.75", width: "14.5", height: "12.5", rx: "2" }],
    [
      "rect",
      {
        x: "7.5",
        y: "7",
        width: "5.25",
        height: "4.75",
        rx: "1",
        fill: "currentColor",
        stroke: "none",
      },
    ],
  ],
);
export { PictureInPicture2Icon as PictureInPicture2 };
export const PilcrowIcon = /* @__PURE__ */ solidIcon("lucide-pilcrow", pierreParagraph);
export const PinIcon = /* @__PURE__ */ lineIcon("lucide-pin", [
  [
    "path",
    {
      d: "M5.25 1h5.5a1.38 1.38 0 0 1 .25 2.74l-.5.09v3.11c0 .57.3 1.09.79 1.38l1.25.74c.59.35.96.99.96 1.68v.26a.75.75 0 0 1-.75.75h-9.5A.75.75 0 0 1 2.5 11v-.26c0-.69.37-1.33.96-1.68l1.25-.74c.49-.29.79-.81.79-1.38V3.83L5 3.74A1.38 1.38 0 0 1 5.25 1ZM8 11.75v3.5",
    },
  ],
]);
export const PinOffIcon = /* @__PURE__ */ lineIcon("lucide-pin-off", [
  ["path", { d: "M1.5 1.5l13 13" }],
  [
    "path",
    {
      d: "M5.25 1h5.5a1.38 1.38 0 0 1 .25 2.74l-.5.09v3.11c0 .57.3 1.09.79 1.38l1.25.74M5.15 7.94l-1.69 1.12c-.59.35-.96.99-.96 1.68v.26c0 .41.34.75.75.75h5.5M8 11.75v3.5",
    },
  ],
]);
export const PlayIcon = /* @__PURE__ */ lineIcon("lucide-play", [
  [
    "path",
    {
      d: "M3 2.55C3 1.48 4.16.82 5.08 1.36l9.14 5.45a1.38 1.38 0 0 1 0 2.38l-9.14 5.45C4.16 15.18 3 14.52 3 13.45Z",
    },
  ],
]);
export { PlayIcon as Play };
export const PlugIcon = /* @__PURE__ */ lineIcon("lucide-plug", [
  [
    "path",
    {
      d: "M5.5.9V5m5-4.1V5M4 5h8a1 1 0 0 1 1 1v2.25A3.75 3.75 0 0 1 9.25 12h-2.5A3.75 3.75 0 0 1 3 8.25V6a1 1 0 0 1 1-1ZM8 12v3.1",
    },
  ],
]);
export const Plug2Icon = /* @__PURE__ */ lineIcon("lucide-plug2 lucide-plug-2", [
  ["path", { d: "M5.5.9V5m5-4.1V5m-8.75 0h12.5M3.25 5v2.25a4.75 4.75 0 1 0 9.5 0V5M8 12v3.1" }],
]);
export const PlusIcon = /* @__PURE__ */ solidIcon("lucide-plus", pierrePlus);
export { PlusIcon as Plus };
export const PowerIcon = /* @__PURE__ */ lineIcon("lucide-power", [
  ["path", { d: "M8 .75v6.5M4.25 3A6.75 6.75 0 1 0 11.75 3" }],
]);
export { PowerIcon as Power };
export const PresentationIcon = /* @__PURE__ */ lineIcon("lucide-presentation", [
  [
    "path",
    {
      d: "M.75 1.75h14.5m-13.25 0V9a1.75 1.75 0 0 0 1.75 1.75h8.5A1.75 1.75 0 0 0 14 9V1.75M8 10.75v2M4.25 15 8 12.75 11.75 15",
    },
  ],
]);
export const QrCodeIcon = /* @__PURE__ */ lineIcon("lucide-qr-code", [
  ["rect", { x: "1", y: "1", width: "5.5", height: "5.5", rx: "1" }],
  ["rect", { x: "9.5", y: "1", width: "5.5", height: "5.5", rx: "1" }],
  ["rect", { x: "1", y: "9.5", width: "5.5", height: "5.5", rx: "1" }],
  ["circle", { cx: "3.75", cy: "3.75", r: "0.85", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "12.25", cy: "3.75", r: "0.85", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "3.75", cy: "12.25", r: "0.85", fill: "currentColor", stroke: "none" }],
  ["path", { d: "M9.5 9.5h2.75v2.75H15M9.5 12.25V15h2.75" }],
  ["circle", { cx: "15", cy: "9.5", r: "0.75", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "15", cy: "15", r: "0.75", fill: "currentColor", stroke: "none" }],
]);
export const QuoteIcon = /* @__PURE__ */ solidIcon("lucide-quote", pierreBlockquote);
export const RadioTowerIcon = /* @__PURE__ */ lineIcon("lucide-radio-tower", [
  [
    "path",
    {
      d: "M2.75 1.25a7.5 7.5 0 0 0 0 10.5M5 3.5a4.25 4.25 0 0 0 0 6m8.25-8.25a7.5 7.5 0 0 1 0 10.5M11 3.5a4.25 4.25 0 0 1 0 6M5.25 15.25 8 6.5l2.75 8.75",
    },
  ],
  ["circle", { cx: "8", cy: "6.5", r: "1.5", fill: "currentColor", stroke: "none" }],
]);
export { RadioTowerIcon as RadioTower };
export const Redo2Icon = /* @__PURE__ */ lineIcon("lucide-redo2 lucide-redo-2", [
  [
    "g",
    { transform: "matrix(-1 0 0 1 16 0)" },
    [["path", { d: "M5.5 1.75 1.25 6l4.25 4.25M1.5 6H11a4 4 0 1 1 0 8H7.5" }]],
  ],
]);
export const RefreshCwIcon = /* @__PURE__ */ lineIcon("lucide-refresh-cw", reloadArrow);
export const ReplyIcon = /* @__PURE__ */ lineIcon("lucide-reply", [
  ["path", { d: "M5.75 3 1.25 7.5l4.5 4.5M1.5 7.5h8.25a5 5 0 0 1 5 5V14" }],
]);
export const RotateCcwIcon = /* @__PURE__ */ lineIcon("lucide-rotate-ccw", [
  ["path", { d: "M1.25 1.75V6H5.5M1.5 6a6.625 6.625 0 1 1 .5 5" }],
]);
export { RotateCcwIcon as RotateCcw };
export const RotateCwIcon = /* @__PURE__ */ lineIcon("lucide-rotate-cw", reloadArrow);
export const RouteIcon = /* @__PURE__ */ lineIcon("lucide-route", [
  ["circle", { cx: "3", cy: "13", r: "2" }],
  ["circle", { cx: "13", cy: "3", r: "2" }],
  ["path", { d: "M5 13h7.5a2.5 2.5 0 0 0 0-5h-9a2.5 2.5 0 0 1 0-5H11" }],
]);
export const Rows3Icon = /* @__PURE__ */ solidIcon("lucide-rows3 lucide-rows-3", pierreDiffStacked);
export const ScaleIcon = /* @__PURE__ */ lineIcon("lucide-scale", [
  [
    "path",
    {
      d: "M8 1v13.75m-3.75 0h7.5M1.75 4.25c2 0 4.5-.55 6.25-1.5 1.75.95 4.25 1.5 6.25 1.5M3.25 4.25.75 10c.85 1.4 4.15 1.4 5 0ZM12.75 4.25 10.25 10c.85 1.4 4.15 1.4 5 0Z",
    },
  ],
]);
export const ScanIcon = /* @__PURE__ */ lineIcon("lucide-scan", [
  [
    "path",
    {
      d: "M5 1H3a2 2 0 0 0-2 2v2m10-4h2a2 2 0 0 1 2 2v2M1 11v2a2 2 0 0 0 2 2h2m6 0h2a2 2 0 0 0 2-2v-2M4 8h8",
    },
  ],
]);
export { ScanIcon as Scan };
export const ScrollTextIcon = /* @__PURE__ */ solidIcon("lucide-scroll-text", pierreLogs);
export const SearchIcon = /* @__PURE__ */ solidIcon("lucide-search", pierreMagnifyingGlass);
export const SendIcon = /* @__PURE__ */ lineIcon("lucide-send", [
  [
    "path",
    {
      d: "M14.02 1.09a.7.7 0 0 1 .89.89l-4.46 12.54a.74.74 0 0 1-1.38.03L6.75 9.25.94 6.93a.74.74 0 0 1 .03-1.38ZM6.75 9.25l7.8-7.8",
    },
  ],
]);
export const ServerIcon = /* @__PURE__ */ solidIcon("lucide-server", pierreServer);
export const SettingsIcon = /* @__PURE__ */ solidIcon("lucide-settings", pierreGear);
export const Settings2Icon = /* @__PURE__ */ solidIcon(
  "lucide-settings2 lucide-settings-2",
  pierreSliders,
);
export const ShieldIcon = /* @__PURE__ */ solidIcon("lucide-shield", pierreShield);
export const ShieldCheckIcon = /* @__PURE__ */ lineIcon("lucide-shield-check", [
  ["path", { d: "M8 .875 14 3v4.25c0 4.25-2.875 7.125-6 7.875C4.875 14.375 2 11.5 2 7.25V3Z" }],
  ["path", { d: "m5.125 7.625 2 2 3.875-4" }],
]);
export const ShieldOffIcon = /* @__PURE__ */ lineIcon("lucide-shield-off", [
  ["path", { d: "M1.5 1.5l13 13" }],
  [
    "path",
    {
      d: "M5.25 1.75 8 .75l6 2.17v4.83c-.1 1.1-.37 2.14-.77 3.05M2 5v2.75c.62 6.39 6 7.5 6 7.5a7.4 7.4 0 0 0 3-1.44",
    },
  ],
]);
export const ShieldQuestionIcon = /* @__PURE__ */ lineIcon("lucide-shield-question-mark", [
  ["path", { d: "M8 .875 14 3v4.25c0 4.25-2.875 7.125-6 7.875C4.875 14.375 2 11.5 2 7.25V3Z" }],
  [
    "path",
    {
      d: "M6.125 5.75C6.125 4.625 7 4.125 8 4.125c1.25 0 1.875.625 1.875 1.625C9.875 7.375 8 7.25 8 8.625",
    },
  ],
  ["circle", { cx: "8", cy: "11", r: "0.875", fill: "currentColor", stroke: "none" }],
]);
export const ShuffleIcon = /* @__PURE__ */ lineIcon("lucide-shuffle", [
  [
    "path",
    {
      d: "M1 3.5h1.75c4.5 0 5.75 9 10.25 9h2m-2.5-2.5 2.5 2.5-2.5 2.5M1 12.5h1.75c1.47 0 2.61-.93 3.65-2.18m3.2-4.64C10.64 4.43 11.78 3.5 13.25 3.5H15M12.5 1 15 3.5 12.5 6",
    },
  ],
]);
export const SlidersHorizontalIcon = /* @__PURE__ */ solidIcon(
  "lucide-sliders-horizontal",
  pierreSliders,
);
export { SlidersHorizontalIcon as SlidersHorizontal };
export const SmartphoneIcon = /* @__PURE__ */ lineIcon("lucide-smartphone", [
  ["rect", { x: "3", y: "0.75", width: "10", height: "14.5", rx: "2.25" }],
  ["path", { d: "M6.75 12.75h2.5" }],
]);
export { SmartphoneIcon as Smartphone };
export const SmilePlusIcon = /* @__PURE__ */ lineIcon("lucide-smile-plus", [
  ["path", { d: "M14.875 7A7 7 0 1 1 9 1.125M5 10a3.5 3.5 0 0 0 6 0M13 1v4m-2-2h4" }],
  ["circle", { cx: "5.5", cy: "6.75", r: "0.875", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "10.5", cy: "6.75", r: "0.875", fill: "currentColor", stroke: "none" }],
]);
export const SquareIcon = /* @__PURE__ */ lineIcon("lucide-square", [
  ["rect", { x: "1.75", y: "1.75", width: "12.5", height: "12.5", rx: "2.25" }],
]);
export { SquareIcon as Square };
export const SquareArrowDownLeftIcon = /* @__PURE__ */ lineIcon("lucide-square-arrow-down-left", [
  ["rect", { x: "1", y: "1", width: "14", height: "14", rx: "2.5" }],
  ["path", { d: "M11.25 4.75 4.75 11.25m0-4.5v4.5h4.5" }],
]);
export const SquareArrowOutUpRightIcon = /* @__PURE__ */ lineIcon(
  "lucide-square-arrow-out-up-right",
  [
    [
      "path",
      {
        d: "M7.25 2H3a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8.75M9.75 1H15v5.25M15 1 7.5 8.5",
      },
    ],
  ],
);
export const SquareDashedIcon = /* @__PURE__ */ solidIcon(
  "lucide-square-dashed",
  pierreSquircleDash,
);
export const SquareMenuIcon = /* @__PURE__ */ solidIcon("lucide-square-menu", pierreMenu);
export const SquarePenIcon = /* @__PURE__ */ solidIcon("lucide-square-pen", pierreSquirclePencil);
export const SquareSplitHorizontalIcon = /* @__PURE__ */ lineIcon(
  "lucide-square-split-horizontal",
  [
    ["rect", { x: "1", y: "1.5", width: "14", height: "13", rx: "2" }],
    ["path", { d: "M8 1.5v13" }],
  ],
);
export { SquareSplitHorizontalIcon as SquareSplitHorizontal };
export const SquareSplitVerticalIcon = /* @__PURE__ */ lineIcon("lucide-square-split-vertical", [
  ["rect", { x: "1", y: "1.5", width: "14", height: "13", rx: "2" }],
  ["path", { d: "M1 8h14" }],
]);
export { SquareSplitVerticalIcon as SquareSplitVertical };
export const StarIcon = /* @__PURE__ */ solidIcon("lucide-star", pierreStar, {
  filled: pierreStarFill,
});
export const SunIcon = /* @__PURE__ */ solidIcon("lucide-sun", pierreColorModeLight);
export const Table2Icon = /* @__PURE__ */ solidIcon(
  "lucide-table2 lucide-table-2",
  pierreFileSpreadsheet,
);
export const TagIcon = /* @__PURE__ */ solidIcon("lucide-tag", pierreTag);
export const TargetIcon = /* @__PURE__ */ lineIcon("lucide-target", [
  ["circle", { cx: "8", cy: "8", r: "7.25" }],
  ["circle", { cx: "8", cy: "8", r: "4" }],
  ["circle", { cx: "8", cy: "8", r: "1.25", fill: "currentColor", stroke: "none" }],
]);
export const TerminalIcon = /* @__PURE__ */ solidIcon("lucide-terminal", pierreSquircleTerminal);
export const TerminalSquareIcon = /* @__PURE__ */ solidIcon(
  "lucide-square-terminal",
  pierreSquircleTerminal,
);
export { TerminalSquareIcon as TerminalSquare };
export const TextIcon = /* @__PURE__ */ lineIcon("lucide-text-align-start", [
  ["path", { d: "M1 2.5h14M1 6.25h10M1 10h14M1 13.75h8" }],
]);
export const TextSearchIcon = /* @__PURE__ */ lineIcon("lucide-text-search", [
  ["path", { d: "M1 2h14M1 6h5M1 10h3M1 14h5" }],
  ["circle", { cx: "10", cy: "10", r: "3.125" }],
  ["path", { d: "m12.25 12.25 2.875 2.875" }],
]);
export const TextWrapIcon = /* @__PURE__ */ solidIcon("lucide-text-wrap", pierreWordWrap);
export const TicketIcon = /* @__PURE__ */ lineIcon("lucide-ticket", [
  [
    "path",
    {
      d: "M.75 5.75V4c0-.97.78-1.75 1.75-1.75h11c.97 0 1.75.78 1.75 1.75v1.75a2.25 2.25 0 0 0 0 4.5V12c0 .97-.78 1.75-1.75 1.75h-11c-.97 0-1.75-.78-1.75-1.75v-1.75a2.25 2.25 0 0 0 0-4.5ZM10 2.5v2m0 2.75v1.5m0 2.75v2",
    },
  ],
]);
export const TimerIcon = /* @__PURE__ */ lineIcon("lucide-timer", [
  ["circle", { cx: "8", cy: "9.25", r: "5.875" }],
  ["path", { d: "M6 1h4M8 1v2.25m4.375 1.875L14 3.5M8 9.25l2.25-2.5" }],
]);
export const Trash2Icon = /* @__PURE__ */ solidIcon("lucide-trash2 lucide-trash-2", pierreTrash);
export { Trash2Icon as Trash2 };
export const TrendingDownIcon = /* @__PURE__ */ lineIcon("lucide-trending-down", [
  ["path", { d: "M1 4.25 5.25 8.5l3.5-3.5L15 11.25m-5 0h5v-5" }],
]);
export const TrendingUpIcon = /* @__PURE__ */ solidIcon("lucide-trending-up", pierreLineGraph);
export const TriangleAlertIcon = /* @__PURE__ */ solidIcon(
  "lucide-triangle-alert",
  pierreTriangleBang,
);
export const TypeIcon = /* @__PURE__ */ solidIcon("lucide-type", pierreType);
export { TypeIcon as Type };
export const Undo2Icon = /* @__PURE__ */ lineIcon("lucide-undo2 lucide-undo-2", [
  ["path", { d: "M5.5 1.75 1.25 6l4.25 4.25M1.5 6H11a4 4 0 1 1 0 8H7.5" }],
]);
export const UnfoldVerticalIcon = /* @__PURE__ */ solidIcon(
  "lucide-unfold-vertical",
  pierreArrowsRowExpand,
);
export const UngroupIcon = /* @__PURE__ */ lineIcon("lucide-ungroup", [
  ["rect", { x: "1.5", y: "1.5", width: "8", height: "5.25", rx: "1.25" }],
  ["rect", { x: "6.5", y: "9.25", width: "8", height: "5.25", rx: "1.25" }],
]);
export const Unlink2Icon = /* @__PURE__ */ solidIcon(
  "lucide-unlink2 lucide-unlink-2",
  pierreUnlink,
);
export { Unlink2Icon as Unlink2 };
export const UnplugIcon = /* @__PURE__ */ solidIcon("lucide-unplug", pierreUnlink);
export const UploadIcon = /* @__PURE__ */ lineIcon("lucide-upload", [
  ["path", { d: "M1 9v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M8 11V1m-4 4 4-4 4 4" }],
]);
export const UserIcon = /* @__PURE__ */ solidIcon("lucide-user", pierrePerson);
export const UserCheckIcon = /* @__PURE__ */ lineIcon("lucide-user-check", [
  ["circle", { cx: "5.75", cy: "4.125", r: "3" }],
  [
    "path",
    {
      d: "M5.75 8.875C3.25 8.875 1 10.625 1 12.625c0 1.75 1.625 2.125 4.75 2.125s4.75-.375 4.75-2.125c0-2-2.25-3.75-4.75-3.75Z",
    },
  ],
  ["path", { d: "M10.75 7.25 12.25 8.75 15.25 5.5" }],
]);
export const UserLockIcon = /* @__PURE__ */ lineIcon("lucide-user-lock", [
  ["circle", { cx: "5.75", cy: "4.125", r: "3" }],
  [
    "path",
    {
      d: "M8 9.38a5.64 5.64 0 0 0-2.25-.5C3.25 8.88 1 10.62 1 12.62c0 1.75 1.62 2.13 4.75 2.13h1.5M11 9.75V8.5a1.625 1.625 0 0 1 3.25 0v1.25",
    },
  ],
  ["rect", { x: "10", y: "9.75", width: "5.25", height: "5.25", rx: "1.25" }],
]);
export const UserPlusIcon = /* @__PURE__ */ lineIcon("lucide-user-plus", [
  ["circle", { cx: "5.75", cy: "4.125", r: "3" }],
  [
    "path",
    {
      d: "M5.75 8.875C3.25 8.875 1 10.625 1 12.625c0 1.75 1.625 2.125 4.75 2.125s4.75-.375 4.75-2.125c0-2-2.25-3.75-4.75-3.75Z",
    },
  ],
  ["path", { d: "M10.75 6.5h4.5M13 4.25v4.5" }],
]);
export const UserRoundIcon = /* @__PURE__ */ solidIcon("lucide-user-round", pierrePerson);
export const UserRoundXIcon = /* @__PURE__ */ lineIcon("lucide-user-round-x", [
  ["circle", { cx: "5.75", cy: "4.125", r: "3" }],
  [
    "path",
    {
      d: "M5.75 8.875C3.25 8.875 1 10.625 1 12.625c0 1.75 1.625 2.125 4.75 2.125s4.75-.375 4.75-2.125c0-2-2.25-3.75-4.75-3.75Z",
    },
  ],
  ["path", { d: "m11.25 5 4 4m0-4-4 4" }],
]);
export const UsersIcon = /* @__PURE__ */ lineIcon("lucide-users", [
  ["circle", { cx: "5.75", cy: "4.125", r: "3" }],
  [
    "path",
    {
      d: "M5.75 8.875C3.25 8.875 1 10.625 1 12.625c0 1.75 1.625 2.125 4.75 2.125s4.75-.375 4.75-2.125c0-2-2.25-3.75-4.75-3.75Z",
    },
  ],
  [
    "path",
    { d: "M10.75 1.375a3 3 0 0 1 0 5.75m1.25 2c2 .75 3 2 3 3.5 0 1.25-.875 1.75-2.25 1.875" },
  ],
]);
export const Volume2Icon = /* @__PURE__ */ lineIcon("lucide-volume2 lucide-volume-2", [
  [
    "path",
    {
      d: "M.75 6.25c0-.55.45-1 1-1h1.67c.38 0 .74-.14 1.02-.4l2.8-2.59c.48-.44 1.26-.1 1.26.55v10.38c0 .65-.78.99-1.26.55l-2.8-2.59a1.5 1.5 0 0 0-1.02-.4H1.75c-.55 0-1-.45-1-1Z",
    },
  ],
  ["path", { d: "M11 5.25a4.25 4.25 0 0 1 0 5.5m2-7.5a7.1 7.1 0 0 1 0 9.5" }],
]);
export const VolumeOffIcon = /* @__PURE__ */ lineIcon("lucide-volume-off", [
  ["path", { d: "M1.5 1.5l13 13" }],
  [
    "path",
    {
      d: "M6.35 3.14l.89-.88c.48-.44 1.26-.1 1.26.55v2.44M3 5.25H1.75a1 1 0 0 0-1 1v3.5a1 1 0 0 0 1 1h1.67c.38 0 .74.14 1.02.4l2.8 2.59c.48.44 1.26.1 1.26-.55v-2M11 5.25A4.25 4.25 0 0 1 12 8m1-4.75a7.1 7.1 0 0 1 1.35 7.82",
    },
  ],
]);
export const VolumeXIcon = /* @__PURE__ */ lineIcon("lucide-volume-x", [
  [
    "path",
    {
      d: "M.75 6.25c0-.55.45-1 1-1h1.67c.38 0 .74-.14 1.02-.4l2.8-2.59c.48-.44 1.26-.1 1.26.55v10.38c0 .65-.78.99-1.26.55l-2.8-2.59a1.5 1.5 0 0 0-1.02-.4H1.75c-.55 0-1-.45-1-1Z",
    },
  ],
  ["path", { d: "m11.25 6 4 4m0-4-4 4" }],
]);
export const WifiOffIcon = /* @__PURE__ */ lineIcon("lucide-wifi-off", [
  ["path", { d: "M1.5 1.5l13 13" }],
  [
    "path",
    {
      d: "M6.25 3.25a11.5 11.5 0 0 1 9 2.5M.75 5.75a12 12 0 0 1 1.88-1.27M3.25 8.75a7.2 7.2 0 0 1 2.21-1.31M10 7.25a7.2 7.2 0 0 1 2.75 1.5M5.75 11.5a3.4 3.4 0 0 1 2.75-.82",
    },
  ],
  ["circle", { cx: "8", cy: "14", r: "1", fill: "currentColor", stroke: "none" }],
]);
export const WorkflowIcon = /* @__PURE__ */ lineIcon("lucide-workflow", [
  ["rect", { x: "1", y: "1", width: "6", height: "6", rx: "1.5" }],
  ["rect", { x: "9", y: "9", width: "6", height: "6", rx: "1.5" }],
  ["path", { d: "M4 7v3c0 1.1.9 2 2 2h3" }],
]);
export const WrapTextIcon = /* @__PURE__ */ solidIcon("lucide-text-wrap", pierreWordWrap);
export const WrenchIcon = /* @__PURE__ */ lineIcon("lucide-wrench", [
  [
    "path",
    {
      d: "M14.94 3.96a4.75 4.75 0 0 1-5.87 6.07l-4.61 4.61a2.19 2.19 0 0 1-3.1-3.1l4.61-4.61a4.75 4.75 0 0 1 6.07-5.87L9.02 4.08l.48 2.42 2.42.48Z",
    },
  ],
]);
export const XIcon = /* @__PURE__ */ solidIcon("lucide-x", pierreX);
export { XIcon as X };
export const XCircleIcon = /* @__PURE__ */ solidIcon("lucide-circle-x", pierreCircleX);
export const ZapIcon = /* @__PURE__ */ solidIcon("lucide-zap", pierreBolt, {
  filled: pierreBoltFill,
});
