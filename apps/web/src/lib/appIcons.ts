import { isElectron } from "~/env";
// oxlint-disable-next-line eslint/no-restricted-imports -- Only the browser fallbacks below are referenced. PR glyphs stay in pullRequestIcons.
import * as web from "lucide-react";
export type { AppIcon, AppIconProps } from "./desktopIcons";

// The preload installs the bridge before the renderer starts. Browser sessions skip this chunk.
export const desktopIcons = isElectron ? await import("./desktopIcons") : undefined;

export const ActivityIcon = desktopIcons?.ActivityIcon ?? web.ActivityIcon;
export const AlarmClockIcon = desktopIcons?.AlarmClockIcon ?? web.AlarmClockIcon;
export const AlarmClockOffIcon = desktopIcons?.AlarmClockOffIcon ?? web.AlarmClockOffIcon;
export const AlertTriangleIcon = desktopIcons?.AlertTriangleIcon ?? web.AlertTriangleIcon;
export const AppWindowIcon = desktopIcons?.AppWindowIcon ?? web.AppWindowIcon;
export const ArchiveIcon = desktopIcons?.ArchiveIcon ?? web.ArchiveIcon;
const ArchiveXIcon = desktopIcons?.ArchiveXIcon ?? web.ArchiveXIcon;
export const ArrowDownIcon = desktopIcons?.ArrowDownIcon ?? web.ArrowDownIcon;
export const ArrowDownUpIcon = desktopIcons?.ArrowDownUpIcon ?? web.ArrowDownUpIcon;
export const ArrowLeftIcon = desktopIcons?.ArrowLeftIcon ?? web.ArrowLeftIcon;
export const ArrowRightIcon = desktopIcons?.ArrowRightIcon ?? web.ArrowRightIcon;
export const ArrowRightLeftIcon = desktopIcons?.ArrowRightLeftIcon ?? web.ArrowRightLeftIcon;
export const ArrowUpCircleIcon = desktopIcons?.ArrowUpCircleIcon ?? web.ArrowUpCircleIcon;
export const ArrowUpDownIcon = desktopIcons?.ArrowUpDownIcon ?? web.ArrowUpDownIcon;
export const ArrowUpIcon = desktopIcons?.ArrowUpIcon ?? web.ArrowUpIcon;
export const ArrowUpLeftIcon = desktopIcons?.ArrowUpLeftIcon ?? web.ArrowUpLeftIcon;
export const ArrowUpRightIcon = desktopIcons?.ArrowUpRightIcon ?? web.ArrowUpRightIcon;
export const AtSignIcon = desktopIcons?.AtSignIcon ?? web.AtSignIcon;
export const AudioLinesIcon = desktopIcons?.AudioLinesIcon ?? web.AudioLinesIcon;
export const BatteryIcon = desktopIcons?.BatteryIcon ?? web.BatteryIcon;
export const BlocksIcon = desktopIcons?.BlocksIcon ?? web.BlocksIcon;
export const BookOpenIcon = desktopIcons?.BookOpenIcon ?? web.BookOpenIcon;
export const BookmarkIcon = desktopIcons?.BookmarkIcon ?? web.BookmarkIcon;
export const BotIcon = desktopIcons?.BotIcon ?? web.BotIcon;
export const BoxIcon = desktopIcons?.BoxIcon ?? web.BoxIcon;
export const BrainIcon = desktopIcons?.BrainIcon ?? web.BrainIcon;
export const BugIcon = desktopIcons?.BugIcon ?? web.BugIcon;
export const BuildingIcon = desktopIcons?.BuildingIcon ?? web.BuildingIcon;
export const CableIcon = desktopIcons?.CableIcon ?? web.CableIcon;
export const CalendarArrowDownIcon =
  desktopIcons?.CalendarArrowDownIcon ?? web.CalendarArrowDownIcon;
export const CalendarArrowUpIcon = desktopIcons?.CalendarArrowUpIcon ?? web.CalendarArrowUpIcon;
export const CalendarClockIcon = desktopIcons?.CalendarClockIcon ?? web.CalendarClockIcon;
export const CalendarIcon = desktopIcons?.CalendarIcon ?? web.CalendarIcon;
const CameraIcon = desktopIcons?.CameraIcon ?? web.CameraIcon;
export const ChartNoAxesColumnIcon =
  desktopIcons?.ChartNoAxesColumnIcon ?? web.ChartNoAxesColumnIcon;
export const CheckIcon = desktopIcons?.CheckIcon ?? web.CheckIcon;
export const CheckCheckIcon = desktopIcons?.CheckCheckIcon ?? web.CheckCheckIcon;
export const CheckCircle2Icon = desktopIcons?.CheckCircle2Icon ?? web.CheckCircle2Icon;
export const ChevronDownIcon = desktopIcons?.ChevronDownIcon ?? web.ChevronDownIcon;
export const ChevronLeftIcon = desktopIcons?.ChevronLeftIcon ?? web.ChevronLeftIcon;
export const ChevronRightIcon = desktopIcons?.ChevronRightIcon ?? web.ChevronRightIcon;
export const ChevronUpIcon = desktopIcons?.ChevronUpIcon ?? web.ChevronUpIcon;
export const ChevronsDownUpIcon = desktopIcons?.ChevronsDownUpIcon ?? web.ChevronsDownUpIcon;
export const ChevronsLeftRightEllipsisIcon =
  desktopIcons?.ChevronsLeftRightEllipsisIcon ?? web.ChevronsLeftRightEllipsisIcon;
export const ChevronsUpDownIcon = desktopIcons?.ChevronsUpDownIcon ?? web.ChevronsUpDownIcon;
export const CircleAlertIcon = desktopIcons?.CircleAlertIcon ?? web.CircleAlertIcon;
export const CircleArrowUpIcon = desktopIcons?.CircleArrowUpIcon ?? web.CircleArrowUpIcon;
export const CircleCheckIcon = desktopIcons?.CircleCheckIcon ?? web.CircleCheckIcon;
export const CircleDashedIcon = desktopIcons?.CircleDashedIcon ?? web.CircleDashedIcon;
export const CircleDotDashedIcon = desktopIcons?.CircleDotDashedIcon ?? web.CircleDotDashedIcon;
export const CircleDotIcon = desktopIcons?.CircleDotIcon ?? web.CircleDotIcon;
export const CircleHelpIcon = desktopIcons?.CircleHelpIcon ?? web.CircleHelpIcon;
export const CircleIcon = desktopIcons?.CircleIcon ?? web.CircleIcon;
export const CircleSlashIcon = desktopIcons?.CircleSlashIcon ?? web.CircleSlashIcon;
export const CircleStopIcon = desktopIcons?.CircleStopIcon ?? web.CircleStopIcon;
export const CircleXIcon = desktopIcons?.CircleXIcon ?? web.CircleXIcon;
export const ClipboardCopyIcon = desktopIcons?.ClipboardCopyIcon ?? web.ClipboardCopyIcon;
export const Clock3Icon = desktopIcons?.Clock3Icon ?? web.Clock3Icon;
export const ClockAlertIcon = desktopIcons?.ClockAlertIcon ?? web.ClockAlertIcon;
export const ClockIcon = desktopIcons?.ClockIcon ?? web.ClockIcon;
export const CloudDownloadIcon = desktopIcons?.CloudDownloadIcon ?? web.CloudDownloadIcon;
export const CloudIcon = desktopIcons?.CloudIcon ?? web.CloudIcon;
export const CloudOffIcon = desktopIcons?.CloudOffIcon ?? web.CloudOffIcon;
export const CloudUploadIcon = desktopIcons?.CloudUploadIcon ?? web.CloudUploadIcon;
export const Code2Icon = desktopIcons?.Code2Icon ?? web.Code2Icon;
export const CodeIcon = desktopIcons?.CodeIcon ?? web.CodeIcon;
export const Columns2Icon = desktopIcons?.Columns2Icon ?? web.Columns2Icon;
export const CopyIcon = desktopIcons?.CopyIcon ?? web.CopyIcon;
export const CornerLeftUpIcon = desktopIcons?.CornerLeftUpIcon ?? web.CornerLeftUpIcon;
export const CornerUpRightIcon = desktopIcons?.CornerUpRightIcon ?? web.CornerUpRightIcon;
export const CpuIcon = desktopIcons?.CpuIcon ?? web.CpuIcon;
export const DatabaseIcon = desktopIcons?.DatabaseIcon ?? web.DatabaseIcon;
export const DownloadIcon = desktopIcons?.DownloadIcon ?? web.DownloadIcon;
export const EllipsisIcon = desktopIcons?.EllipsisIcon ?? web.EllipsisIcon;
export const EraserIcon = desktopIcons?.EraserIcon ?? web.EraserIcon;
export const ExternalLinkIcon = desktopIcons?.ExternalLinkIcon ?? web.ExternalLinkIcon;
export const EyeIcon = desktopIcons?.EyeIcon ?? web.EyeIcon;
export const EyeOffIcon = desktopIcons?.EyeOffIcon ?? web.EyeOffIcon;
export const FileCode2Icon = desktopIcons?.FileCode2Icon ?? web.FileCode2Icon;
export const FileDiffIcon = desktopIcons?.FileDiffIcon ?? web.FileDiffIcon;
export const FileIcon = desktopIcons?.FileIcon ?? web.FileIcon;
export const FileJsonIcon = desktopIcons?.FileJsonIcon ?? web.FileJsonIcon;
export const FileSearchIcon = desktopIcons?.FileSearchIcon ?? web.FileSearchIcon;
export const FileSpreadsheetIcon = desktopIcons?.FileSpreadsheetIcon ?? web.FileSpreadsheetIcon;
export const FileTextIcon = desktopIcons?.FileTextIcon ?? web.FileTextIcon;
const FilesIcon = desktopIcons?.FilesIcon ?? web.FilesIcon;
export const FilmIcon = desktopIcons?.FilmIcon ?? web.FilmIcon;
export const FingerprintPatternIcon =
  desktopIcons?.FingerprintPatternIcon ?? web.FingerprintPatternIcon;
export const FlaskConicalIcon = desktopIcons?.FlaskConicalIcon ?? web.FlaskConicalIcon;
export const FlaskConicalOffIcon = desktopIcons?.FlaskConicalOffIcon ?? web.FlaskConicalOffIcon;
export const FoldVerticalIcon = desktopIcons?.FoldVerticalIcon ?? web.FoldVerticalIcon;
export const FolderClosedIcon = desktopIcons?.FolderClosedIcon ?? web.FolderClosedIcon;
export const FolderCodeIcon = desktopIcons?.FolderCodeIcon ?? web.FolderCodeIcon;
export const FolderGit2Icon = desktopIcons?.FolderGit2Icon ?? web.FolderGit2Icon;
export const FolderGitIcon = desktopIcons?.FolderGitIcon ?? web.FolderGitIcon;
export const FolderIcon = desktopIcons?.FolderIcon ?? web.FolderIcon;
export const FolderOpenIcon = desktopIcons?.FolderOpenIcon ?? web.FolderOpenIcon;
export const FolderPlusIcon = desktopIcons?.FolderPlusIcon ?? web.FolderPlusIcon;
export const FolderSearchIcon = desktopIcons?.FolderSearchIcon ?? web.FolderSearchIcon;
export const FolderTreeIcon = desktopIcons?.FolderTreeIcon ?? web.FolderTreeIcon;
export const FolderXIcon = desktopIcons?.FolderXIcon ?? web.FolderXIcon;
export const GaugeIcon = desktopIcons?.GaugeIcon ?? web.GaugeIcon;
export const GitBranchIcon = desktopIcons?.GitBranchIcon ?? web.GitBranchIcon;
export const GitBranchPlusIcon = desktopIcons?.GitBranchPlusIcon ?? web.GitBranchPlusIcon;
export const GitCommitHorizontalIcon =
  desktopIcons?.GitCommitHorizontalIcon ?? web.GitCommitHorizontalIcon;
export const GitCommitIcon = desktopIcons?.GitCommitIcon ?? web.GitCommitIcon;
export const GitForkIcon = desktopIcons?.GitForkIcon ?? web.GitForkIcon;
export const GlobeIcon = desktopIcons?.GlobeIcon ?? web.GlobeIcon;
const Globe2Icon = desktopIcons?.Globe2Icon ?? web.Globe2Icon;
export const GripVerticalIcon = desktopIcons?.GripVerticalIcon ?? web.GripVerticalIcon;
export const HammerIcon = desktopIcons?.HammerIcon ?? web.HammerIcon;
export const HardDriveIcon = desktopIcons?.HardDriveIcon ?? web.HardDriveIcon;
export const HashIcon = desktopIcons?.HashIcon ?? web.HashIcon;
export const HeadphonesIcon = desktopIcons?.HeadphonesIcon ?? web.HeadphonesIcon;
export const HistoryIcon = desktopIcons?.HistoryIcon ?? web.HistoryIcon;
const HomeIcon = desktopIcons?.HomeIcon ?? web.HomeIcon;
export const HourglassIcon = desktopIcons?.HourglassIcon ?? web.HourglassIcon;
export const ImageIcon = desktopIcons?.ImageIcon ?? web.ImageIcon;
export const InboxIcon = desktopIcons?.InboxIcon ?? web.InboxIcon;
export const InfoIcon = desktopIcons?.InfoIcon ?? web.InfoIcon;
export const KeyRoundIcon = desktopIcons?.KeyRoundIcon ?? web.KeyRoundIcon;
export const KeyboardIcon = desktopIcons?.KeyboardIcon ?? web.KeyboardIcon;
export const LanguagesIcon = desktopIcons?.LanguagesIcon ?? web.LanguagesIcon;
export const LaptopIcon = desktopIcons?.LaptopIcon ?? web.LaptopIcon;
export const LayersIcon = desktopIcons?.LayersIcon ?? web.LayersIcon;
export const LightbulbIcon = desktopIcons?.LightbulbIcon ?? web.LightbulbIcon;
export const Link2Icon = desktopIcons?.Link2Icon ?? web.Link2Icon;
export const Link2OffIcon = desktopIcons?.Link2OffIcon ?? web.Link2OffIcon;
export const LinkIcon = desktopIcons?.LinkIcon ?? web.LinkIcon;
export const ListChecksIcon = desktopIcons?.ListChecksIcon ?? web.ListChecksIcon;
export const ListFilterIcon = desktopIcons?.ListFilterIcon ?? web.ListFilterIcon;
export const ListPlusIcon = desktopIcons?.ListPlusIcon ?? web.ListPlusIcon;
export const ListTodoIcon = desktopIcons?.ListTodoIcon ?? web.ListTodoIcon;
export const ListTreeIcon = desktopIcons?.ListTreeIcon ?? web.ListTreeIcon;
export const LoaderCircleIcon = desktopIcons?.LoaderCircleIcon ?? web.LoaderCircleIcon;
export const LockIcon = desktopIcons?.LockIcon ?? web.LockIcon;
export const LockOpenIcon = desktopIcons?.LockOpenIcon ?? web.LockOpenIcon;
export const LogInIcon = desktopIcons?.LogInIcon ?? web.LogInIcon;
export const MailIcon = desktopIcons?.MailIcon ?? web.MailIcon;
export const MailOpenIcon = desktopIcons?.MailOpenIcon ?? web.MailOpenIcon;
export const MaximizeIcon = desktopIcons?.MaximizeIcon ?? web.MaximizeIcon;
export const Maximize2Icon = desktopIcons?.Maximize2Icon ?? web.Maximize2Icon;
export const MemoryStickIcon = desktopIcons?.MemoryStickIcon ?? web.MemoryStickIcon;
export const MessageCircleIcon = desktopIcons?.MessageCircleIcon ?? web.MessageCircleIcon;
export const MessageCircleQuestionIcon =
  desktopIcons?.MessageCircleQuestionIcon ?? web.MessageCircleQuestionIcon;
export const MessageSquareDashedIcon =
  desktopIcons?.MessageSquareDashedIcon ?? web.MessageSquareDashedIcon;
export const MessageSquareIcon = desktopIcons?.MessageSquareIcon ?? web.MessageSquareIcon;
export const MessageSquareOffIcon = desktopIcons?.MessageSquareOffIcon ?? web.MessageSquareOffIcon;
export const MessageSquarePlusIcon =
  desktopIcons?.MessageSquarePlusIcon ?? web.MessageSquarePlusIcon;
export const MessageSquareTextIcon =
  desktopIcons?.MessageSquareTextIcon ?? web.MessageSquareTextIcon;
export const MessageSquareWarningIcon =
  desktopIcons?.MessageSquareWarningIcon ?? web.MessageSquareWarningIcon;
export const MessagesSquareIcon = desktopIcons?.MessagesSquareIcon ?? web.MessagesSquareIcon;
export const MicIcon = desktopIcons?.MicIcon ?? web.MicIcon;
export const MicOffIcon = desktopIcons?.MicOffIcon ?? web.MicOffIcon;
export const Minimize2Icon = desktopIcons?.Minimize2Icon ?? web.Minimize2Icon;
export const MinusIcon = desktopIcons?.MinusIcon ?? web.MinusIcon;
export const MonitorIcon = desktopIcons?.MonitorIcon ?? web.MonitorIcon;
export const MonitorSmartphoneIcon =
  desktopIcons?.MonitorSmartphoneIcon ?? web.MonitorSmartphoneIcon;
export const MonitorUpIcon = desktopIcons?.MonitorUpIcon ?? web.MonitorUpIcon;
export const MoonIcon = desktopIcons?.MoonIcon ?? web.MoonIcon;
export const MoreHorizontalIcon = desktopIcons?.MoreHorizontalIcon ?? web.MoreHorizontalIcon;
const MoreVerticalIcon = desktopIcons?.MoreVerticalIcon ?? web.MoreVerticalIcon;
export const MousePointer2Icon = desktopIcons?.MousePointer2Icon ?? web.MousePointer2Icon;
export const MousePointerClickIcon =
  desktopIcons?.MousePointerClickIcon ?? web.MousePointerClickIcon;
export const MoveUpRightIcon = desktopIcons?.MoveUpRightIcon ?? web.MoveUpRightIcon;
export const OctagonAlertIcon = desktopIcons?.OctagonAlertIcon ?? web.OctagonAlertIcon;
export const OctagonXIcon = desktopIcons?.OctagonXIcon ?? web.OctagonXIcon;
export const PackageIcon = desktopIcons?.PackageIcon ?? web.PackageIcon;
export const PackagePlusIcon = desktopIcons?.PackagePlusIcon ?? web.PackagePlusIcon;
export const PaintbrushIcon = desktopIcons?.PaintbrushIcon ?? web.PaintbrushIcon;
export const PaletteIcon = desktopIcons?.PaletteIcon ?? web.PaletteIcon;
export const PanelBottomIcon = desktopIcons?.PanelBottomIcon ?? web.PanelBottomIcon;
export const PanelLeftCloseIcon = desktopIcons?.PanelLeftCloseIcon ?? web.PanelLeftCloseIcon;
export const PanelLeftIcon = desktopIcons?.PanelLeftIcon ?? web.PanelLeftIcon;
export const PanelRightIcon = desktopIcons?.PanelRightIcon ?? web.PanelRightIcon;
export const PanelsTopLeftIcon = desktopIcons?.PanelsTopLeftIcon ?? web.PanelsTopLeftIcon;
export const PaperclipIcon = desktopIcons?.PaperclipIcon ?? web.PaperclipIcon;
export const PauseIcon = desktopIcons?.PauseIcon ?? web.PauseIcon;
export const PenLineIcon = desktopIcons?.PenLineIcon ?? web.PenLineIcon;
export const PencilIcon = desktopIcons?.PencilIcon ?? web.PencilIcon;
const PictureInPicture2Icon = desktopIcons?.PictureInPicture2Icon ?? web.PictureInPicture2Icon;
export const PilcrowIcon = desktopIcons?.PilcrowIcon ?? web.PilcrowIcon;
export const PinIcon = desktopIcons?.PinIcon ?? web.PinIcon;
export const PinOffIcon = desktopIcons?.PinOffIcon ?? web.PinOffIcon;
export const PlayIcon = desktopIcons?.PlayIcon ?? web.PlayIcon;
export const Plug2Icon = desktopIcons?.Plug2Icon ?? web.Plug2Icon;
export const PlugIcon = desktopIcons?.PlugIcon ?? web.PlugIcon;
export const PlusIcon = desktopIcons?.PlusIcon ?? web.PlusIcon;
const PowerIcon = desktopIcons?.PowerIcon ?? web.PowerIcon;
export const PresentationIcon = desktopIcons?.PresentationIcon ?? web.PresentationIcon;
export const QrCodeIcon = desktopIcons?.QrCodeIcon ?? web.QrCodeIcon;
export const QuoteIcon = desktopIcons?.QuoteIcon ?? web.QuoteIcon;
const RadioTowerIcon = desktopIcons?.RadioTowerIcon ?? web.RadioTowerIcon;
export const Redo2Icon = desktopIcons?.Redo2Icon ?? web.Redo2Icon;
export const RefreshCwIcon = desktopIcons?.RefreshCwIcon ?? web.RefreshCwIcon;
export const ReplyIcon = desktopIcons?.ReplyIcon ?? web.ReplyIcon;
export const RotateCcwIcon = desktopIcons?.RotateCcwIcon ?? web.RotateCcwIcon;
export const RotateCwIcon = desktopIcons?.RotateCwIcon ?? web.RotateCwIcon;
export const RouteIcon = desktopIcons?.RouteIcon ?? web.RouteIcon;
export const Rows3Icon = desktopIcons?.Rows3Icon ?? web.Rows3Icon;
export const ScaleIcon = desktopIcons?.ScaleIcon ?? web.ScaleIcon;
export const ScanIcon = desktopIcons?.ScanIcon ?? web.ScanIcon;
export const ScrollTextIcon = desktopIcons?.ScrollTextIcon ?? web.ScrollTextIcon;
export const SearchIcon = desktopIcons?.SearchIcon ?? web.SearchIcon;
export const SendIcon = desktopIcons?.SendIcon ?? web.SendIcon;
export const ServerIcon = desktopIcons?.ServerIcon ?? web.ServerIcon;
export const Settings2Icon = desktopIcons?.Settings2Icon ?? web.Settings2Icon;
export const SettingsIcon = desktopIcons?.SettingsIcon ?? web.SettingsIcon;
export const ShieldAlertIcon = desktopIcons?.ShieldAlertIcon ?? web.ShieldAlertIcon;
export const ShieldCheckIcon = desktopIcons?.ShieldCheckIcon ?? web.ShieldCheckIcon;
export const ShieldIcon = desktopIcons?.ShieldIcon ?? web.ShieldIcon;
export const ShieldOffIcon = desktopIcons?.ShieldOffIcon ?? web.ShieldOffIcon;
export const ShieldQuestionIcon = desktopIcons?.ShieldQuestionIcon ?? web.ShieldQuestionIcon;
export const ShuffleIcon = desktopIcons?.ShuffleIcon ?? web.ShuffleIcon;
export const SlidersHorizontalIcon =
  desktopIcons?.SlidersHorizontalIcon ?? web.SlidersHorizontalIcon;
export const SmartphoneIcon = desktopIcons?.SmartphoneIcon ?? web.SmartphoneIcon;
export const SmilePlusIcon = desktopIcons?.SmilePlusIcon ?? web.SmilePlusIcon;
export const SquareIcon = desktopIcons?.SquareIcon ?? web.SquareIcon;
export const SquareArrowDownLeftIcon =
  desktopIcons?.SquareArrowDownLeftIcon ?? web.SquareArrowDownLeftIcon;
export const SquareArrowOutUpRightIcon =
  desktopIcons?.SquareArrowOutUpRightIcon ?? web.SquareArrowOutUpRightIcon;
export const SquareDashedIcon = desktopIcons?.SquareDashedIcon ?? web.SquareDashedIcon;
export const SquareMenuIcon = desktopIcons?.SquareMenuIcon ?? web.SquareMenuIcon;
export const SquarePenIcon = desktopIcons?.SquarePenIcon ?? web.SquarePenIcon;
const SquareSplitHorizontalIcon =
  desktopIcons?.SquareSplitHorizontalIcon ?? web.SquareSplitHorizontalIcon;
const SquareSplitVerticalIcon =
  desktopIcons?.SquareSplitVerticalIcon ?? web.SquareSplitVerticalIcon;
export const StarIcon = desktopIcons?.StarIcon ?? web.StarIcon;
export const SunIcon = desktopIcons?.SunIcon ?? web.SunIcon;
export const Table2Icon = desktopIcons?.Table2Icon ?? web.Table2Icon;
export const TagIcon = desktopIcons?.TagIcon ?? web.TagIcon;
export const TargetIcon = desktopIcons?.TargetIcon ?? web.TargetIcon;
export const TerminalIcon = desktopIcons?.TerminalIcon ?? web.TerminalIcon;
const TerminalSquareIcon = desktopIcons?.TerminalSquareIcon ?? web.TerminalSquareIcon;
export const TextIcon = desktopIcons?.TextIcon ?? web.TextIcon;
export const TextSearchIcon = desktopIcons?.TextSearchIcon ?? web.TextSearchIcon;
export const TextWrapIcon = desktopIcons?.TextWrapIcon ?? web.TextWrapIcon;
export const TicketIcon = desktopIcons?.TicketIcon ?? web.TicketIcon;
export const TimerIcon = desktopIcons?.TimerIcon ?? web.TimerIcon;
export const Trash2Icon = desktopIcons?.Trash2Icon ?? web.Trash2Icon;
export const TrendingDownIcon = desktopIcons?.TrendingDownIcon ?? web.TrendingDownIcon;
export const TrendingUpIcon = desktopIcons?.TrendingUpIcon ?? web.TrendingUpIcon;
export const TriangleAlertIcon = desktopIcons?.TriangleAlertIcon ?? web.TriangleAlertIcon;
export const TypeIcon = desktopIcons?.TypeIcon ?? web.TypeIcon;
export const Undo2Icon = desktopIcons?.Undo2Icon ?? web.Undo2Icon;
export const UnfoldVerticalIcon = desktopIcons?.UnfoldVerticalIcon ?? web.UnfoldVerticalIcon;
export const UngroupIcon = desktopIcons?.UngroupIcon ?? web.UngroupIcon;
export const Unlink2Icon = desktopIcons?.Unlink2Icon ?? web.Unlink2Icon;
export const UnplugIcon = desktopIcons?.UnplugIcon ?? web.UnplugIcon;
export const UploadIcon = desktopIcons?.UploadIcon ?? web.UploadIcon;
export const UserCheckIcon = desktopIcons?.UserCheckIcon ?? web.UserCheckIcon;
export const UserIcon = desktopIcons?.UserIcon ?? web.UserIcon;
export const UserLockIcon = desktopIcons?.UserLockIcon ?? web.UserLockIcon;
export const UserPlusIcon = desktopIcons?.UserPlusIcon ?? web.UserPlusIcon;
export const UserRoundIcon = desktopIcons?.UserRoundIcon ?? web.UserRoundIcon;
export const UserRoundXIcon = desktopIcons?.UserRoundXIcon ?? web.UserRoundXIcon;
export const UsersIcon = desktopIcons?.UsersIcon ?? web.UsersIcon;
export const Volume2Icon = desktopIcons?.Volume2Icon ?? web.Volume2Icon;
export const VolumeOffIcon = desktopIcons?.VolumeOffIcon ?? web.VolumeOffIcon;
export const VolumeXIcon = desktopIcons?.VolumeXIcon ?? web.VolumeXIcon;
export const WifiOffIcon = desktopIcons?.WifiOffIcon ?? web.WifiOffIcon;
export const WorkflowIcon = desktopIcons?.WorkflowIcon ?? web.WorkflowIcon;
export const WrapTextIcon = desktopIcons?.WrapTextIcon ?? web.WrapTextIcon;
export const WrenchIcon = desktopIcons?.WrenchIcon ?? web.WrenchIcon;
export const XIcon = desktopIcons?.XIcon ?? web.XIcon;
export const XCircleIcon = desktopIcons?.XCircleIcon ?? web.XCircleIcon;
export const ZapIcon = desktopIcons?.ZapIcon ?? web.ZapIcon;

export {
  ArchiveXIcon as ArchiveX,
  ArrowLeftIcon as ArrowLeft,
  ArrowRightIcon as ArrowRight,
  ArrowUpRightIcon as ArrowUpRight,
  BotIcon as Bot,
  BoxIcon as Box,
  CameraIcon as Camera,
  CheckIcon as Check,
  ChevronDownIcon as ChevronDown,
  ChevronLeftIcon as ChevronLeft,
  ChevronRightIcon as ChevronRight,
  CircleAlertIcon as CircleAlert,
  ExternalLinkIcon as ExternalLink,
  FileDiffIcon as FileDiff,
  FilesIcon as Files,
  FolderTreeIcon as FolderTree,
  GlobeIcon as Globe,
  Globe2Icon as Globe2,
  HistoryIcon as History,
  HomeIcon as Home,
  KeyboardIcon as Keyboard,
  Link2Icon as Link2,
  MaximizeIcon as Maximize,
  MessageCircleIcon as MessageCircle,
  MessagesSquareIcon as MessagesSquare,
  MinusIcon as Minus,
  MoreHorizontalIcon as MoreHorizontal,
  MoreVerticalIcon as MoreVertical,
  MousePointer2Icon as MousePointer2,
  MousePointerClickIcon as MousePointerClick,
  PictureInPicture2Icon as PictureInPicture2,
  PlayIcon as Play,
  PlusIcon as Plus,
  PowerIcon as Power,
  RadioTowerIcon as RadioTower,
  RotateCcwIcon as RotateCcw,
  SlidersHorizontalIcon as SlidersHorizontal,
  SmartphoneIcon as Smartphone,
  SquareIcon as Square,
  SquareSplitHorizontalIcon as SquareSplitHorizontal,
  SquareSplitVerticalIcon as SquareSplitVertical,
  TerminalSquareIcon as TerminalSquare,
  Trash2Icon as Trash2,
  TypeIcon as Type,
  Unlink2Icon as Unlink2,
  XIcon as X,
};
