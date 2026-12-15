import { createElement, type FC, type RefAttributes, type SVGProps } from "react";
import * as glyph from "@hugeicons/core-free-icons";

type IconSvgElement = ReadonlyArray<readonly [string, Readonly<Record<string, string | number>>]>;

export type AppIconProps = RefAttributes<SVGSVGElement> &
  Partial<SVGProps<SVGSVGElement>> & {
    size?: string | number;
    absoluteStrokeWidth?: boolean;
  };

export type AppIcon = FC<AppIconProps>;

interface PreparedPrimitive {
  readonly tag: string;
  readonly key: string | number;
  readonly attrs: Readonly<Record<string, string | number>>;
  readonly usesCurrentColorFill: boolean;
}

function preparePrimitives(icon: IconSvgElement): ReadonlyArray<PreparedPrimitive> {
  return icon.map(([tag, rawAttrs], index) => {
    const isFillOnly =
      rawAttrs.fill !== undefined &&
      rawAttrs.fill !== "none" &&
      (rawAttrs.stroke === undefined || rawAttrs.stroke === "none");
    const attrs: Record<string, string | number> = {};
    for (const [attr, value] of Object.entries(rawAttrs)) {
      if (
        attr === "key" ||
        attr === "stroke" ||
        attr === "strokeWidth" ||
        attr === "strokeLinecap" ||
        attr === "strokeLinejoin"
      ) {
        continue;
      }
      attrs[attr] = value;
    }
    if (isFillOnly) {
      attrs.stroke = "none";
    }
    return {
      tag,
      key: rawAttrs.key ?? index,
      attrs,
      usesCurrentColorFill: isFillOnly && rawAttrs.fill === "currentColor",
    };
  });
}

function hasA11yProp(props: Record<string, unknown>): boolean {
  for (const [prop, value] of Object.entries(props)) {
    if (value !== undefined && (prop.startsWith("aria-") || prop === "role" || prop === "title")) {
      return true;
    }
  }
  return false;
}

// Existing custom themes target svg.lucide and individual icon classes.
function desktopIcon(icon: IconSvgElement, name: string): AppIcon {
  const primitives = preparePrimitives(icon);
  const baseClassName = `lucide lucide-${name}`;
  return function AppIcon({
    className = "",
    color = "currentColor",
    size = 24,
    strokeWidth = 2,
    absoluteStrokeWidth = false,
    children,
    ...props
  }) {
    const labelled = Boolean(children) || hasA11yProp(props);
    const computedStrokeWidth = absoluteStrokeWidth
      ? (Number(strokeWidth) * 24) / Number(size)
      : strokeWidth;
    const combinedClassName = className ? `${baseClassName} ${className}` : baseClassName;
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth={computedStrokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden={labelled ? undefined : true}
        className={combinedClassName}
        {...props}
      >
        {primitives.map((primitive) =>
          createElement(
            primitive.tag,
            primitive.usesCurrentColorFill && color !== "currentColor"
              ? { ...primitive.attrs, fill: color, key: primitive.key }
              : { ...primitive.attrs, key: primitive.key },
          ),
        )}
        {children}
      </svg>
    );
  };
}

export const ActivityIcon = desktopIcon(glyph.Pulse01Icon, "activity");
export const AlarmClockIcon = desktopIcon(glyph.AlarmClockIcon, "alarm-clock");
export const AlarmClockOffIcon = desktopIcon(glyph.AlarmClockOffIcon, "alarm-clock-off");
export const AlertTriangleIcon = desktopIcon(glyph.TriangleAlertIcon, "triangle-alert");
export const AppWindowIcon = desktopIcon(glyph.AppWindowIcon, "app-window");
export const ArchiveIcon = desktopIcon(glyph.ArchiveIcon, "archive");
export const ArchiveXIcon = desktopIcon(glyph.ArchiveXIcon, "archive-x");
export const ArrowDownIcon = desktopIcon(glyph.ArrowDown02Icon, "arrow-down");
export const ArrowDownUpIcon = desktopIcon(glyph.ArrowUpDownIcon, "arrow-down-up");
export const ArrowLeftIcon = desktopIcon(glyph.ArrowLeft02Icon, "arrow-left");
export const ArrowRightIcon = desktopIcon(glyph.ArrowRight02Icon, "arrow-right");
export const ArrowRightLeftIcon = desktopIcon(glyph.ArrowLeftRightIcon, "arrow-right-left");
export const ArrowUpCircleIcon = desktopIcon(glyph.CircleArrowUp02Icon, "circle-arrow-up");
export const ArrowUpDownIcon = desktopIcon(glyph.ArrowUpDownIcon, "arrow-up-down");
export const ArrowUpIcon = desktopIcon(glyph.ArrowUp02Icon, "arrow-up");
export const ArrowUpLeftIcon = desktopIcon(glyph.ArrowUpLeft01Icon, "arrow-up-left");
export const ArrowUpRightIcon = desktopIcon(glyph.ArrowUpRight01Icon, "arrow-up-right");
export const AtSignIcon = desktopIcon(glyph.AtSignIcon, "at-sign");
export const AudioLinesIcon = desktopIcon(glyph.AudioLinesIcon, "audio-lines");
export const BatteryIcon = desktopIcon(glyph.BatteryIcon, "battery");
export const BlocksIcon = desktopIcon(glyph.BlocksIcon, "blocks");
export const BookOpenIcon = desktopIcon(glyph.BookOpen01Icon, "book-open");
export const BookmarkIcon = desktopIcon(glyph.Bookmark01Icon, "bookmark");
export const BotIcon = desktopIcon(glyph.BotIcon, "bot");
export const BoxIcon = desktopIcon(glyph.BoxIcon, "box");
export const BrainIcon = desktopIcon(glyph.BrainIcon, "brain");
export const BrowserIcon = desktopIcon(glyph.BrowserIcon, "browser");
export const BugIcon = desktopIcon(glyph.Bug01Icon, "bug");
export const BuildingIcon = desktopIcon(glyph.BuildingIcon, "building");
export const CableIcon = desktopIcon(glyph.CableIcon, "cable");
export const CalendarArrowDownIcon = desktopIcon(
  glyph.CalendarArrowDownIcon,
  "calendar-arrow-down",
);
export const CalendarArrowUpIcon = desktopIcon(glyph.CalendarArrowUpIcon, "calendar-arrow-up");
export const CalendarClockIcon = desktopIcon(glyph.CalendarClockIcon, "calendar-clock");
export const CalendarIcon = desktopIcon(glyph.Calendar01Icon, "calendar");
export const CameraIcon = desktopIcon(glyph.Camera01Icon, "camera");
export const ChartNoAxesColumnIcon = desktopIcon(
  glyph.ChartNoAxesColumnIcon,
  "chart-no-axes-column",
);
export const CheckCircle2Icon = desktopIcon(glyph.CircleCheckIcon, "circle-check");
export const CheckCheckIcon = desktopIcon(glyph.TickDouble02Icon, "check-check");
export const CheckIcon = desktopIcon(glyph.CheckIcon, "check");
export const ChevronDownIcon = desktopIcon(glyph.ChevronDownIcon, "chevron-down");
export const ChevronLeftIcon = desktopIcon(glyph.ChevronLeftIcon, "chevron-left");
export const ChevronRightIcon = desktopIcon(glyph.ChevronRightIcon, "chevron-right");
export const ChevronUpIcon = desktopIcon(glyph.ChevronUpIcon, "chevron-up");
export const ChevronsDownUpIcon = desktopIcon(glyph.ChevronsDownUpIcon, "chevrons-down-up");
export const ChevronsLeftRightEllipsisIcon = desktopIcon(
  glyph.ChevronsLeftRightEllipsisIcon,
  "chevrons-left-right-ellipsis",
);
export const ChevronsUpDownIcon = desktopIcon(glyph.UnfoldMoreIcon, "chevrons-up-down");
export const CircleAlertIcon = desktopIcon(glyph.AlertCircleIcon, "circle-alert");
export const CircleArrowUpIcon = desktopIcon(glyph.CircleArrowUp02Icon, "circle-arrow-up");
export const CircleCheckIcon = desktopIcon(glyph.CircleCheckIcon, "circle-check");
export const CircleDashedIcon = desktopIcon(glyph.CircleDashedIcon, "circle-dashed");
export const CircleDotDashedIcon = desktopIcon(glyph.CircleDotDashedIcon, "circle-dot-dashed");
export const CircleDotIcon = desktopIcon(glyph.CircleDotIcon, "circle-dot");
export const CircleHelpIcon = desktopIcon(glyph.HelpCircleIcon, "circle-question-mark");
export const CircleIcon = desktopIcon(glyph.CircleIcon, "circle");
export const CircleSlashIcon = desktopIcon(glyph.CircleSlashIcon, "circle-slash");
export const CircleStopIcon = desktopIcon(glyph.StopCircleIcon, "circle-stop");
export const CircleXIcon = desktopIcon(glyph.CircleXIcon, "circle-x");
export const ClipboardCopyIcon = desktopIcon(glyph.ClipboardCopyIcon, "clipboard-copy");
export const Clock3Icon = desktopIcon(glyph.Clock03Icon, "clock3");
export const ClockAlertIcon = desktopIcon(glyph.ClockAlertIcon, "clock-alert");
export const ClockIcon = desktopIcon(glyph.Clock01Icon, "clock");
export const CloudDownloadIcon = desktopIcon(glyph.CloudDownloadIcon, "cloud-download");
export const CloudIcon = desktopIcon(glyph.CloudIcon, "cloud");
export const CloudOffIcon = desktopIcon(glyph.CloudOffIcon, "cloud-off");
export const CloudUploadIcon = desktopIcon(glyph.CloudUploadIcon, "cloud-upload");
export const Code2Icon = desktopIcon(glyph.CodeXmlIcon, "code-xml");
export const CodeIcon = desktopIcon(glyph.CodeIcon, "code");
export const Columns2Icon = desktopIcon(glyph.LayoutTwoColumnIcon, "columns2");
export const CopyIcon = desktopIcon(glyph.CopyIcon, "copy");
export const CornerLeftUpIcon = desktopIcon(glyph.CornerLeftUpIcon, "corner-left-up");
export const CornerUpRightIcon = desktopIcon(glyph.CornerUpRightIcon, "corner-up-right");
export const CpuIcon = desktopIcon(glyph.CpuIcon, "cpu");
export const DatabaseIcon = desktopIcon(glyph.DatabaseIcon, "database");
export const DownloadIcon = desktopIcon(glyph.Download01Icon, "download");
export const EllipsisIcon = desktopIcon(glyph.EllipsisIcon, "ellipsis");
export const EraserIcon = desktopIcon(glyph.EraserIcon, "eraser");
export const ExternalLinkIcon = desktopIcon(glyph.ExternalLinkIcon, "external-link");
export const EyeIcon = desktopIcon(glyph.EyeIcon, "eye");
export const EyeOffIcon = desktopIcon(glyph.EyeOffIcon, "eye-off");
export const FastForwardIcon = desktopIcon(glyph.FastForwardIcon, "fast-forward");
export const FileCode2Icon = desktopIcon(glyph.FileCodeIcon, "file-code-corner");
export const FileDiffIcon = desktopIcon(glyph.FileDiffIcon, "file-diff");
export const FileIcon = desktopIcon(glyph.File01Icon, "file");
export const FileJsonIcon = desktopIcon(glyph.FileBracesIcon, "file-braces");
export const FileSearchIcon = desktopIcon(glyph.FileSearchIcon, "file-search");
export const FileSpreadsheetIcon = desktopIcon(glyph.FileSpreadsheetIcon, "file-spreadsheet");
export const FileTextIcon = desktopIcon(glyph.FileTextIcon, "file-text");
export const FileXIcon = desktopIcon(glyph.FileXIcon, "file-x");
export const FilesIcon = desktopIcon(glyph.Files01Icon, "files");
export const FilmIcon = desktopIcon(glyph.Film01Icon, "film");
export const FingerprintPatternIcon = desktopIcon(
  glyph.FingerprintPatternIcon,
  "fingerprint-pattern",
);
export const FlaskConicalIcon = desktopIcon(glyph.FlaskConicalIcon, "flask-conical");
export const FlaskConicalOffIcon = desktopIcon(glyph.FlaskConicalOffIcon, "flask-conical-off");
export const FoldVerticalIcon = desktopIcon(glyph.FoldVerticalIcon, "fold-vertical");
export const FolderClosedIcon = desktopIcon(glyph.FolderClosedIcon, "folder-closed");
export const FolderCodeIcon = desktopIcon(glyph.FolderCodeIcon, "folder-code");
export const FolderGit2Icon = desktopIcon(glyph.FolderGit2Icon, "folder-git2");
export const FolderGitIcon = desktopIcon(glyph.FolderGitIcon, "folder-git");
export const FolderIcon = desktopIcon(glyph.Folder01Icon, "folder");
export const FolderOpenIcon = desktopIcon(glyph.FolderOpenIcon, "folder-open");
export const FolderPlusIcon = desktopIcon(glyph.FolderPlusIcon, "folder-plus");
export const FolderSearchIcon = desktopIcon(glyph.FolderSearchIcon, "folder-search");
export const FolderTreeIcon = desktopIcon(glyph.FolderTreeIcon, "folder-tree");
export const FolderXIcon = desktopIcon(glyph.FolderXIcon, "folder-x");
export const GaugeIcon = desktopIcon(glyph.GaugeIcon, "gauge");
export const GitBranchIcon = desktopIcon(glyph.GitBranchIcon, "git-branch");
export const GitBranchPlusIcon = desktopIcon(glyph.GitBranchPlusIcon, "git-branch-plus");
export const GitCommitHorizontalIcon = desktopIcon(
  glyph.GitCommitHorizontalIcon,
  "git-commit-horizontal",
);
export const GitCommitIcon = desktopIcon(glyph.GitCommitIcon, "git-commit-horizontal");
export const GitForkIcon = desktopIcon(glyph.GitForkIcon, "git-fork");
export const GitMergeIcon = desktopIcon(glyph.GitMergeIcon, "git-merge");
export const GitPullRequestArrowIcon = desktopIcon(
  glyph.GitPullRequestArrowIcon,
  "git-pull-request-arrow",
);
export const GitPullRequestClosedIcon = desktopIcon(
  glyph.GitPullRequestClosedIcon,
  "git-pull-request-closed",
);
export const GitPullRequestDraftIcon = desktopIcon(
  glyph.GitPullRequestDraftIcon,
  "git-pull-request-draft",
);
export const Globe2Icon = desktopIcon(glyph.GlobeIcon, "earth");
export const GlobeIcon = desktopIcon(glyph.GlobeIcon, "globe");
export const GripVerticalIcon = desktopIcon(glyph.GripVerticalIcon, "grip-vertical");
export const HammerIcon = desktopIcon(glyph.HammerIcon, "hammer");
export const HardDriveIcon = desktopIcon(glyph.HardDriveIcon, "hard-drive");
export const HashIcon = desktopIcon(glyph.HashIcon, "hash");
export const HeadphonesIcon = desktopIcon(glyph.HeadphonesIcon, "headphones");
export const HistoryIcon = desktopIcon(glyph.HistoryIcon, "history");
export const HomeIcon = desktopIcon(glyph.Home01Icon, "house");
export const HourglassIcon = desktopIcon(glyph.HourglassIcon, "hourglass");
export const ImageIcon = desktopIcon(glyph.Image01Icon, "image");
export const InboxIcon = desktopIcon(glyph.InboxIcon, "inbox");
export const InfoIcon = desktopIcon(glyph.InfoIcon, "info");
export const KeyRoundIcon = desktopIcon(glyph.KeyRoundIcon, "key-round");
export const KeyboardIcon = desktopIcon(glyph.KeyboardIcon, "keyboard");
export const LanguagesIcon = desktopIcon(glyph.LanguagesIcon, "languages");
export const LaptopIcon = desktopIcon(glyph.LaptopIcon, "laptop");
export const LayersIcon = desktopIcon(glyph.Layers01Icon, "layers");
export const LightbulbIcon = desktopIcon(glyph.LightbulbIcon, "lightbulb");
export const Link2Icon = desktopIcon(glyph.Link02Icon, "link2");
export const Link2OffIcon = desktopIcon(glyph.LinkOffIcon, "link2-off");
export const LinkIcon = desktopIcon(glyph.LinkIcon, "link");
export const ListChecksIcon = desktopIcon(glyph.ListChecksIcon, "list-checks");
export const ListFilterIcon = desktopIcon(glyph.ListFilterIcon, "list-filter");
export const ListPlusIcon = desktopIcon(glyph.ListPlusIcon, "list-plus");
export const ListTodoIcon = desktopIcon(glyph.ListTodoIcon, "list-todo");
export const ListTreeIcon = desktopIcon(glyph.ListTreeIcon, "list-tree");
export const LoaderCircleIcon = desktopIcon(glyph.LoaderCircleIcon, "loader-circle");
export const LockIcon = desktopIcon(glyph.LockIcon, "lock");
export const LockOpenIcon = desktopIcon(glyph.LockOpenIcon, "lock-open");
export const LogInIcon = desktopIcon(glyph.LogInIcon, "log-in");
export const MacMiniIcon = desktopIcon(glyph.HardDriveIcon, "mac-mini");
export const MacStudioIcon = desktopIcon(glyph.ServerStack01Icon, "mac-studio");
export const MailIcon = desktopIcon(glyph.Mail01Icon, "mail");
export const MailOpenIcon = desktopIcon(glyph.MailOpenIcon, "mail-open");
export const Maximize2Icon = desktopIcon(glyph.MaximizeScreenIcon, "maximize2");
export const MaximizeIcon = desktopIcon(glyph.Maximize01Icon, "maximize");
export const MemoryStickIcon = desktopIcon(glyph.MemoryStickIcon, "memory-stick");
export const MessageCircleIcon = desktopIcon(glyph.MessageCircleIcon, "message-circle");
export const MessageCircleQuestionIcon = desktopIcon(
  glyph.MessageCircleQuestionMarkIcon,
  "message-circle-question-mark",
);
export const MessageSquareDashedIcon = desktopIcon(
  glyph.MessageSquareDashedIcon,
  "message-square-dashed",
);
export const MessageSquareIcon = desktopIcon(glyph.MessageSquareIcon, "message-square");
export const MessageSquareOffIcon = desktopIcon(glyph.MessageSquareOffIcon, "message-square-off");
export const MessageSquarePlusIcon = desktopIcon(
  glyph.MessageSquarePlusIcon,
  "message-square-plus",
);
export const MessageSquareTextIcon = desktopIcon(
  glyph.MessageSquareTextIcon,
  "message-square-text",
);
export const MessageSquareWarningIcon = desktopIcon(
  glyph.MessageSquareWarningIcon,
  "message-square-warning",
);
export const MessagesSquareIcon = desktopIcon(glyph.MessagesSquareIcon, "messages-square");
export const MicIcon = desktopIcon(glyph.Mic01Icon, "mic");
export const MicOffIcon = desktopIcon(glyph.MicOff02Icon, "mic-off");
export const Minimize2Icon = desktopIcon(glyph.MinimizeScreenIcon, "minimize2");
export const MinusIcon = desktopIcon(glyph.MinusIcon, "minus");
export const MonitorIcon = desktopIcon(glyph.MonitorIcon, "monitor");
export const MonitorSmartphoneIcon = desktopIcon(glyph.MonitorSmartphoneIcon, "monitor-smartphone");
export const MonitorUpIcon = desktopIcon(glyph.MonitorUpIcon, "monitor-up");
export const MoonIcon = desktopIcon(glyph.MoonIcon, "moon");
export const MoreHorizontalIcon = desktopIcon(glyph.MoreHorizontalIcon, "ellipsis");
export const MoreVerticalIcon = desktopIcon(glyph.MoreVerticalIcon, "ellipsis-vertical");
export const MousePointer2Icon = desktopIcon(glyph.Select01Icon, "mouse-pointer2");
export const MousePointerClickIcon = desktopIcon(
  glyph.MousePointerClickIcon,
  "mouse-pointer-click",
);
export const MoveUpRightIcon = desktopIcon(glyph.MoveUpRightIcon, "move-up-right");
export const OctagonAlertIcon = desktopIcon(glyph.OctagonAlertIcon, "octagon-alert");
export const OctagonXIcon = desktopIcon(glyph.OctagonXIcon, "octagon-x");
export const PackageIcon = desktopIcon(glyph.PackageIcon, "package");
export const PackagePlusIcon = desktopIcon(glyph.PackagePlusIcon, "package-plus");
export const PaintbrushIcon = desktopIcon(glyph.PaintbrushIcon, "paintbrush");
export const PaletteIcon = desktopIcon(glyph.PaletteIcon, "palette");
export const PanelBottomIcon = desktopIcon(glyph.PanelBottomIcon, "panel-bottom");
export const PanelLeftCloseIcon = desktopIcon(glyph.PanelLeftCloseIcon, "panel-left-close");
export const PanelLeftIcon = desktopIcon(glyph.PanelLeftIcon, "panel-left");
export const PanelRightIcon = desktopIcon(glyph.PanelRightIcon, "panel-right");
export const PanelsTopLeftIcon = desktopIcon(glyph.PanelsTopLeftIcon, "panels-top-left");
export const PaperclipIcon = desktopIcon(glyph.PaperclipIcon, "paperclip");
export const PauseIcon = desktopIcon(glyph.PauseIcon, "pause");
export const PenLineIcon = desktopIcon(glyph.PenLineIcon, "pen-line");
export const PencilIcon = desktopIcon(glyph.PencilIcon, "pencil");
export const PictureInPicture2Icon = desktopIcon(
  glyph.PictureInPictureOnIcon,
  "picture-in-picture2",
);
export const PilcrowIcon = desktopIcon(glyph.PilcrowIcon, "pilcrow");
export const PinIcon = desktopIcon(glyph.PinIcon, "pin");
export const PinOffIcon = desktopIcon(glyph.PinOffIcon, "pin-off");
export const PlayIcon = desktopIcon(glyph.PlayIcon, "play");
export const Plug2Icon = desktopIcon(glyph.Plug02Icon, "plug2");
export const PlugIcon = desktopIcon(glyph.PlugIcon, "plug");
export const PlusIcon = desktopIcon(glyph.PlusIcon, "plus");
export const PowerIcon = desktopIcon(glyph.PowerIcon, "power");
export const PresentationIcon = desktopIcon(glyph.TeachingIcon, "presentation");
export const QrCodeIcon = desktopIcon(glyph.QrCodeIcon, "qr-code");
export const QuoteIcon = desktopIcon(glyph.QuoteIcon, "quote");
export const RadioTowerIcon = desktopIcon(glyph.RadioTowerIcon, "radio-tower");
export const Redo2Icon = desktopIcon(glyph.Redo03Icon, "redo2");
export const RefreshCwIcon = desktopIcon(glyph.RefreshCwIcon, "refresh-cw");
export const ReplyIcon = desktopIcon(glyph.ReplyIcon, "reply");
export const RotateCcwIcon = desktopIcon(glyph.RotateCcwIcon, "rotate-ccw");
export const RotateCwIcon = desktopIcon(glyph.RotateCwIcon, "rotate-cw");
export const RotateScreenIcon = desktopIcon(glyph.ScreenRotationIcon, "screen-rotation");
export const RouteIcon = desktopIcon(glyph.Route03Icon, "route");
export const Rows3Icon = desktopIcon(glyph.Rows3Icon, "rows3");
export const ScaleIcon = desktopIcon(glyph.ScaleIcon, "scale");
export const ScanIcon = desktopIcon(glyph.ScanIcon, "scan");
export const ScrollTextIcon = desktopIcon(glyph.ScrollTextIcon, "scroll-text");
export const SearchIcon = desktopIcon(glyph.Search01Icon, "search");
export const SendIcon = desktopIcon(glyph.SendIcon, "send");
export const ServerIcon = desktopIcon(glyph.ServerIcon, "server");
export const Settings2Icon = desktopIcon(glyph.Settings02Icon, "settings2");
export const SettingsIcon = desktopIcon(glyph.Settings01Icon, "settings");
export const ShieldAlertIcon = desktopIcon(glyph.ShieldAlertIcon, "shield-alert");
export const ShieldCheckIcon = desktopIcon(glyph.ShieldCheckIcon, "shield-check");
export const ShieldIcon = desktopIcon(glyph.Shield01Icon, "shield");
export const ShieldOffIcon = desktopIcon(glyph.ShieldOffIcon, "shield-off");
export const ShieldQuestionIcon = desktopIcon(glyph.ShieldQuestionMarkIcon, "shield-question-mark");
export const ShuffleIcon = desktopIcon(glyph.ShuffleIcon, "shuffle");
export const SlidersHorizontalIcon = desktopIcon(glyph.SlidersHorizontalIcon, "sliders-horizontal");
export const SmartphoneIcon = desktopIcon(glyph.SmartphoneIcon, "smartphone");
export const SmilePlusIcon = desktopIcon(glyph.SmilePlusIcon, "smile-plus");
export const SnapShotIcon = desktopIcon(glyph.ScanImageIcon, "snap-shot");
export const SquareArrowDownLeftIcon = desktopIcon(
  glyph.SquareArrowDownLeftIcon,
  "square-arrow-down-left",
);
export const SquareArrowOutUpRightIcon = desktopIcon(
  glyph.SquareArrowOutUpRightIcon,
  "square-arrow-out-up-right",
);
export const SquareDashedIcon = desktopIcon(glyph.SquareDashedIcon, "square-dashed");
export const SquareIcon = desktopIcon(glyph.SquareIcon, "square");
export const SquareMenuIcon = desktopIcon(glyph.MenuSquareIcon, "square-menu");
export const SquarePenIcon = desktopIcon(glyph.SquarePenIcon, "square-pen");
export const SquareSplitHorizontalIcon = desktopIcon(
  glyph.SquareSplitHorizontalIcon,
  "square-split-horizontal",
);
export const SquareSplitVerticalIcon = desktopIcon(
  glyph.SquareSplitVerticalIcon,
  "square-split-vertical",
);
export const StarIcon = desktopIcon(glyph.StarIcon, "star");
export const StopIcon = desktopIcon(glyph.StopIcon, "stop");
export const SunIcon = desktopIcon(glyph.Sun01Icon, "sun");
export const Table2Icon = desktopIcon(glyph.LayoutTable02Icon, "table2");
export const TagIcon = desktopIcon(glyph.Tag02Icon, "tag");
export const TargetIcon = desktopIcon(glyph.Target03Icon, "target");
export const TerminalIcon = desktopIcon(glyph.TerminalIcon, "terminal");
export const TerminalSquareIcon = desktopIcon(glyph.SquareTerminalIcon, "square-terminal");
export const TextIcon = desktopIcon(glyph.TextIcon, "text-align-start");
export const TextSearchIcon = desktopIcon(glyph.TextSearchIcon, "text-search");
export const TextWrapIcon = desktopIcon(glyph.TextWrapIcon, "text-wrap");
export const TicketIcon = desktopIcon(glyph.VoucherIcon, "ticket");
export const TimerIcon = desktopIcon(glyph.Timer02Icon, "timer");
export const Trash2Icon = desktopIcon(glyph.WasteIcon, "trash2");
export const TrendingDownIcon = desktopIcon(glyph.TrendingDownIcon, "trending-down");
export const TrendingUpIcon = desktopIcon(glyph.TrendingUpIcon, "trending-up");
export const TriangleAlertIcon = desktopIcon(glyph.TriangleAlertIcon, "triangle-alert");
export const TypeIcon = desktopIcon(glyph.TypeIcon, "type");
export const Undo2Icon = desktopIcon(glyph.UndoIcon, "undo2");
export const UnfoldVerticalIcon = desktopIcon(glyph.UnfoldVerticalIcon, "unfold-vertical");
export const UngroupIcon = desktopIcon(glyph.UngroupIcon, "ungroup");
export const Unlink2Icon = desktopIcon(glyph.Unlink01Icon, "unlink2");
export const UnplugIcon = desktopIcon(glyph.UnplugIcon, "unplug");
export const UploadIcon = desktopIcon(glyph.Upload01Icon, "upload");
export const UserCheckIcon = desktopIcon(glyph.UserCheck01Icon, "user-check");
export const UserIcon = desktopIcon(glyph.UserIcon, "user");
export const UserLockIcon = desktopIcon(glyph.UserLock01Icon, "user-lock");
export const UserPlusIcon = desktopIcon(glyph.UserPlusIcon, "user-plus");
export const UserRoundIcon = desktopIcon(glyph.UserRoundIcon, "user-round");
export const UserRoundXIcon = desktopIcon(glyph.UserRoundXIcon, "user-round-x");
export const UsersIcon = desktopIcon(glyph.UsersIcon, "users");
export const Volume2Icon = desktopIcon(glyph.VolumeUpIcon, "volume2");
export const VolumeOffIcon = desktopIcon(glyph.VolumeOffIcon, "volume-off");
export const VolumeXIcon = desktopIcon(glyph.VolumeXIcon, "volume-x");
export const WifiOffIcon = desktopIcon(glyph.WifiOff01Icon, "wifi-off");
export const WorkflowIcon = desktopIcon(glyph.WorkflowIcon, "workflow");
export const WrapTextIcon = desktopIcon(glyph.TextWrapIcon, "text-wrap");
export const WrenchIcon = desktopIcon(glyph.Wrench02Icon, "wrench");
export const XCircleIcon = desktopIcon(glyph.CircleXIcon, "circle-x");
export const XIcon = desktopIcon(glyph.XIcon, "x");
export const ZapIcon = desktopIcon(glyph.ZapIcon, "zap");
