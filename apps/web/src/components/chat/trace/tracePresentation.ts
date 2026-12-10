import type { TraceAgentLiveness } from "@t3tools/client-runtime/state/thread-trace";
import type { OrchestrationV2TraceItemAction } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";
import {
  AlertCircleIcon,
  BookOpenIcon,
  BotIcon,
  BrainIcon,
  FilePenLineIcon,
  FileTextIcon,
  GlobeIcon,
  MessageSquareIcon,
  MessageSquareTextIcon,
  Minimize2Icon,
  PlugIcon,
  SearchIcon,
  ShieldAlertIcon,
  TerminalIcon,
  UserIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";

type TraceMessage = string | Msg;

export interface TraceActionVisual {
  readonly label: TraceMessage;
  readonly shortLabel: TraceMessage;
  readonly icon: LucideIcon;
  readonly swatchClass: string;
  readonly barClass: string;
  readonly svgFillClass: string;
  readonly svgStrokeClass: string;
  readonly badgeClass: string;
  readonly textClass: string;
}

export const TRACE_ACTION_VISUALS: Record<OrchestrationV2TraceItemAction, TraceActionVisual> = {
  read: {
    label: msg({ context: "trace tool category" })`Read`,
    shortLabel: msg({ context: "trace tool short label" })`Read`,
    icon: FileTextIcon,
    swatchClass: "bg-info",
    barClass: "bg-info/85",
    svgFillClass: "fill-info/85",
    svgStrokeClass: "stroke-info-foreground",
    badgeClass: "bg-info/12 text-info-foreground",
    textClass: "text-info-foreground",
  },
  edit: {
    label: msg({ context: "trace tool category" })`Edit`,
    shortLabel: msg({ context: "trace tool short label" })`Edit`,
    icon: FilePenLineIcon,
    swatchClass: "bg-warning",
    barClass: "bg-warning/85",
    svgFillClass: "fill-warning/90",
    svgStrokeClass: "stroke-warning-foreground",
    badgeClass: "bg-warning/14 text-warning-foreground",
    textClass: "text-warning-foreground",
  },
  command: {
    label: msg({ context: "trace tool category" })`Command`,
    shortLabel: msg({ context: "trace tool short label" })`Cmd`,
    icon: TerminalIcon,
    swatchClass: "bg-success",
    barClass: "bg-success/85",
    svgFillClass: "fill-success/85",
    svgStrokeClass: "stroke-success-foreground",
    badgeClass: "bg-success/12 text-success-foreground",
    textClass: "text-success-foreground",
  },
  search: {
    label: msg({ context: "trace tool category" })`Search`,
    shortLabel: msg({ context: "trace tool short label" })`Search`,
    icon: SearchIcon,
    swatchClass: "bg-trace-search",
    barClass: "bg-trace-search/85",
    svgFillClass: "fill-trace-search/85",
    svgStrokeClass: "stroke-trace-search-foreground",
    badgeClass: "bg-trace-search/12 text-trace-search-foreground",
    textClass: "text-trace-search-foreground",
  },
  web: {
    label: msg({ context: "trace tool category" })`Web`,
    shortLabel: msg({ context: "trace tool short label" })`Web`,
    icon: GlobeIcon,
    swatchClass: "bg-trace-web",
    barClass: "bg-trace-web/85",
    svgFillClass: "fill-trace-web/85",
    svgStrokeClass: "stroke-trace-web-foreground",
    badgeClass: "bg-trace-web/12 text-trace-web-foreground",
    textClass: "text-trace-web-foreground",
  },
  mcp: {
    label: msg({ context: "trace tool category" })`MCP`,
    shortLabel: msg({ context: "trace tool short label" })`MCP`,
    icon: PlugIcon,
    swatchClass: "bg-trace-mcp",
    barClass: "bg-trace-mcp/85",
    svgFillClass: "fill-trace-mcp/85",
    svgStrokeClass: "stroke-trace-mcp-foreground",
    badgeClass: "bg-trace-mcp/12 text-trace-mcp-foreground",
    textClass: "text-trace-mcp-foreground",
  },
  skill: {
    label: msg({ context: "trace tool category" })`Skill`,
    shortLabel: msg({ context: "trace tool short label" })`Skill`,
    icon: BookOpenIcon,
    swatchClass: "bg-guest",
    barClass: "bg-guest/85",
    svgFillClass: "fill-guest/85",
    svgStrokeClass: "stroke-guest-foreground",
    badgeClass: "bg-guest/12 text-guest-foreground",
    textClass: "text-guest-foreground",
  },
  subagent: {
    label: msg({ context: "trace tool category" })`Subagent`,
    shortLabel: msg({ context: "trace tool short label" })`Agent`,
    icon: BotIcon,
    swatchClass: "bg-trace-subagent",
    barClass: "bg-trace-subagent/85",
    svgFillClass: "fill-trace-subagent/85",
    svgStrokeClass: "stroke-trace-subagent-foreground",
    badgeClass: "bg-trace-subagent/12 text-trace-subagent-foreground",
    textClass: "text-trace-subagent-foreground",
  },
  approval: {
    label: msg({ context: "trace tool category" })`Approval`,
    shortLabel: msg({ context: "trace tool short label" })`Approve`,
    icon: ShieldAlertIcon,
    swatchClass: "bg-warning",
    barClass: "bg-warning/85",
    svgFillClass: "fill-warning/85",
    svgStrokeClass: "stroke-warning-foreground/70",
    badgeClass: "bg-warning/15 text-warning-foreground",
    textClass: "text-warning-foreground",
  },
  user_input: {
    label: msg({ context: "trace tool category" })`User input`,
    shortLabel: msg({ context: "trace tool short label" })`Input`,
    icon: MessageSquareIcon,
    swatchClass: "bg-warning",
    barClass: "bg-warning/85",
    svgFillClass: "fill-warning/85",
    svgStrokeClass: "stroke-warning-foreground/70",
    badgeClass: "bg-warning/15 text-warning-foreground",
    textClass: "text-warning-foreground",
  },
  compaction: {
    label: msg({ context: "trace tool category" })`Compaction`,
    shortLabel: msg({ context: "trace tool short label" })`Compact`,
    icon: Minimize2Icon,
    swatchClass: "bg-muted-foreground/70",
    barClass: "bg-muted-foreground/60",
    svgFillClass: "fill-muted-foreground/75",
    svgStrokeClass: "stroke-foreground/60",
    badgeClass: "bg-muted text-muted-foreground",
    textClass: "text-muted-foreground",
  },
  error: {
    label: msg({ context: "trace tool category" })`Error`,
    shortLabel: msg({ context: "trace tool short label" })`Error`,
    icon: AlertCircleIcon,
    swatchClass: "bg-destructive",
    barClass: "bg-destructive/85",
    svgFillClass: "fill-destructive",
    svgStrokeClass: "stroke-destructive",
    badgeClass: "bg-destructive/12 text-destructive",
    textClass: "text-destructive",
  },
  reasoning: {
    label: msg({ context: "trace tool category" })`Reasoning`,
    shortLabel: msg({ context: "trace tool short label" })`Think`,
    icon: BrainIcon,
    swatchClass: "bg-muted-foreground/45",
    barClass: "bg-muted-foreground/40",
    svgFillClass: "fill-muted-foreground/45",
    svgStrokeClass: "stroke-muted-foreground/60",
    badgeClass: "bg-muted text-muted-foreground",
    textClass: "text-muted-foreground",
  },
  assistant: {
    label: msg({ context: "trace tool category" })`Assistant`,
    shortLabel: msg({ context: "trace tool short label" })`Reply`,
    icon: MessageSquareTextIcon,
    swatchClass: "bg-foreground/45",
    barClass: "bg-foreground/35",
    svgFillClass: "fill-foreground/40",
    svgStrokeClass: "stroke-foreground/60",
    badgeClass: "bg-muted text-foreground",
    textClass: "text-foreground",
  },
  user: {
    label: msg({ context: "trace tool category" })`User`,
    shortLabel: msg({ context: "trace tool short label" })`Prompt`,
    icon: UserIcon,
    swatchClass: "bg-primary/65",
    barClass: "bg-primary/60",
    svgFillClass: "fill-primary/65",
    svgStrokeClass: "stroke-primary",
    badgeClass: "bg-primary/12 text-primary",
    textClass: "text-primary",
  },
  other: {
    label: msg({ context: "trace tool category" })`Other`,
    shortLabel: msg({ context: "trace tool short label" })`Other`,
    icon: WrenchIcon,
    swatchClass: "bg-muted-foreground/75",
    barClass: "bg-muted-foreground/70",
    svgFillClass: "fill-muted-foreground/75",
    svgStrokeClass: "stroke-foreground/50",
    badgeClass: "bg-muted text-muted-foreground",
    textClass: "text-muted-foreground",
  },
};

export const TRACE_LIVENESS_LABELS: Record<TraceAgentLiveness, TraceMessage> = {
  running: msg({ context: "trace agent status" })`Running`,
  waiting: msg({ context: "trace agent status" })`Waiting`,
  quiet: msg({ context: "trace agent status" })`Quiet`,
  stalled: msg({ context: "trace agent status" })`Stalled`,
  completed: msg({ context: "trace agent status" })`Done`,
  failed: msg({ context: "trace agent status" })`Failed`,
  cancelled: msg({ context: "trace agent status" })`Stopped`,
  idle: msg({ context: "trace agent status" })`Idle`,
};

export const TRACE_LIVENESS_DOT_CLASS: Record<TraceAgentLiveness, string> = {
  running: "bg-info",
  waiting: "bg-warning",
  quiet: "bg-warning/80",
  stalled: "bg-destructive",
  completed: "bg-success",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground/50",
  idle: "bg-muted-foreground/35",
};

export const TRACE_LIVENESS_BADGE_CLASS: Record<TraceAgentLiveness, string> = {
  running: "bg-info/12 text-info-foreground",
  waiting: "bg-warning/15 text-warning-foreground",
  quiet: "bg-warning/15 text-warning-foreground",
  stalled: "bg-destructive/12 text-destructive",
  completed: "bg-success/12 text-success-foreground",
  failed: "bg-destructive/12 text-destructive",
  cancelled: "bg-muted text-muted-foreground",
  idle: "bg-muted text-muted-foreground",
};

export const PRIMARY_LEGEND_ACTIONS: ReadonlyArray<OrchestrationV2TraceItemAction> = [
  "read",
  "edit",
  "command",
  "search",
  "web",
  "mcp",
  "skill",
  "subagent",
  "other",
];

/** Formats verbose provider model slugs into concise scannable tags for dense trace views. */
export function formatCompactModelName(model: string | null | undefined): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  const strippedDate = trimmed.replace(/-\d{8}$/u, "");
  const claudeMatch = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-(.+))?$/iu.exec(
    strippedDate,
  );
  if (claudeMatch) {
    const family = claudeMatch[1]!.charAt(0).toUpperCase() + claudeMatch[1]!.slice(1).toLowerCase();
    const version = claudeMatch[3] ? `${claudeMatch[2]}.${claudeMatch[3]}` : claudeMatch[2];
    return `${family} ${version}`;
  }
  if (strippedDate.length <= 20) return strippedDate;
  return `${strippedDate.slice(0, 19)}…`;
}

export interface VirtualWindow {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly topSpacerPx: number;
  readonly bottomSpacerPx: number;
}

/** Pure fixed-row virtual windowing slice so long traces render <30 DOM rows. */
export function computeVirtualWindow(input: {
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly totalCount: number;
  readonly rowHeight: number;
  readonly overscan?: number;
}): VirtualWindow {
  const { scrollTop, viewportHeight, totalCount, rowHeight, overscan = 6 } = input;
  if (totalCount <= 0 || rowHeight <= 0) {
    return { startIndex: 0, endIndex: 0, topSpacerPx: 0, bottomSpacerPx: 0 };
  }
  const effectiveViewport = viewportHeight > 0 ? viewportHeight : rowHeight * 12;
  const rawStart = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visibleCount = Math.ceil(effectiveViewport / rowHeight);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(totalCount, rawStart + visibleCount + overscan);
  return {
    startIndex,
    endIndex,
    topSpacerPx: startIndex * rowHeight,
    bottomSpacerPx: Math.max(0, (totalCount - endIndex) * rowHeight),
  };
}
