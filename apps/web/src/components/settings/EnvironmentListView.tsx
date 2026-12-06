import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CableIcon,
  ChevronRightIcon,
  CloudIcon,
  GitBranchIcon,
  GlobeIcon,
  InfinityIcon,
  LaptopIcon,
  MonitorIcon,
  NetworkIcon,
  PinIcon,
  ServerIcon,
  TerminalIcon,
  UnplugIcon,
  WaypointsIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "~/lib/utils";
import { AppleIcon, LinuxIcon } from "../Icons";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import type { EnvironmentRow } from "./EnvironmentRow";
import {
  diskUsedFraction,
  type EnvironmentGroupKey,
  type EnvironmentListItem,
  type ListSort,
} from "./environmentList.logic";

type GT = ReturnType<typeof useGT>;
type ItemProps = { item: EnvironmentListItem };

const routeIcons = {
  loopback: MonitorIcon,
  lan: CableIcon,
  relay: CloudIcon,
  tailnet: WaypointsIcon,
  vpn: NetworkIcon,
  ssh: TerminalIcon,
  public: GlobeIcon,
};

export function routeLabel(route: EnvironmentListItem["route"], gt: GT) {
  switch (route) {
    case "loopback":
      return gt`This device`;
    case "lan":
      return "LAN";
    case "relay":
      return "T3 Connect";
    case "tailnet":
      return "Tailscale";
    case "vpn":
      return "VPN";
    case "public":
      return gt({ context: "kind of network route: a public internet address" })`Public`;
    case "ssh":
      return "SSH";
    case null:
      return "–";
  }
}

export function statusLabel({ status, statusText }: EnvironmentListItem, gt: GT) {
  switch (status) {
    case "unsupported":
      // The connection names the problem, such as a client that needs an update.
      return statusText;
    case "online":
      return gt({ context: "machine connection status" })`Online`;
    case "connecting":
      return gt`Connecting`;
    case "unreachable":
      return gt({ context: "machine connection status" })`Unreachable`;
    case "offline":
      return gt`Offline`;
    case "off":
      return gt({ context: "environment switched off" })`Off`;
  }
}

export function groupLabel(key: EnvironmentGroupKey, gt: GT) {
  switch (key) {
    case "server":
      return gt({ context: "group of machines" })`Servers`;
    case "mac":
      return gt({ context: "group of machines" })`Macs`;
    case "windows":
      return gt({ context: "group of machines" })`Windows PCs`;
    case "linux":
      return gt({ context: "group of machines" })`Linux PCs`;
    case "other":
      return gt({ context: "group of machines of an unknown type" })`Other`;
    case "lan":
      return gt({ context: "group of machines on the local network" })`On LAN`;
    case "remote":
      return gt({ context: "group of machines reached over the internet" })`Remote`;
    case "offline":
      return gt`Offline`;
    case "always":
      return gt`Always online`;
    case "demand":
      return gt({ context: "group of machines that are not expected to stay online" })`On demand`;
    case "all":
      return gt`All machines`;
  }
}

function gigabytes(bytes: number, digits = 0) {
  return (bytes / 2 ** 30).toFixed(digits);
}

const percent = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;

function uptimeLabel(seconds: number, gt: GT) {
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return gt`${{ days }}d ${{ hours: hours % 24 }}h`;
  if (hours > 0) return gt`${{ hours }}h ${{ minutes: minutes % 60 }}m`;
  return gt`${{ minutes }}m`;
}

const CHASSIS = {
  rack: (
    <>
      <path fill="currentColor" stroke="none" opacity=".2" d="M3 4h28v10H3zm0 14h28v10H3z" />
      <path d="M3 4h28v10H3zm0 14h28v10H3zM7 9h2m3 0h2m8 0h5M7 23h2m3 0h2m8 0h5" />
    </>
  ),
  mini: (
    <>
      <path fill="currentColor" stroke="none" opacity=".24" d="M2 14 7 6h20l5 8v11H2z" />
      <path d="M2 14 7 6h20l5 8m-30 0h30v10H2z" />
      <path d="M6 19h5m2 0h2m10 0h3" />
    </>
  ),
  tower: (
    <>
      <path fill="currentColor" stroke="none" opacity=".22" d="M6 2h15v28H6zm15 0 7 4v21l-7 3" />
      <path d="M6 2h15v28H6zm15 0 7 4v21l-7 3M10 7h7m-7 4h7m-7 14h3" />
      <circle cx="13.5" cy="18" r="2.5" />
    </>
  ),
  laptop: (
    <>
      <path fill="currentColor" stroke="none" opacity=".21" d="M5 5h24v17H5z" />
      <path d="M5 5h24v17H5zM5 22l-3 4h30l-3-4M14 22h6M9 10l3 3-3 3m6 0h5" />
    </>
  ),
};

const CHASSIS_BY_KIND: Record<EnvironmentMachineKind, keyof typeof CHASSIS> = {
  server: "rack",
  cloud: "rack",
  linux: "tower",
  desktop: "tower",
  laptop: "laptop",
  "mac-mini": "mini",
  "mac-studio": "mini",
};

/**
 * A machine outline in a color that stays the same for one environment. `plain` draws it in the
 * text color, for a glyph that sits on a picture.
 */
function DeviceGlyph({
  item,
  plain,
  className,
}: ItemProps & { plain?: boolean; className?: string }) {
  let hash = 0;
  for (const char of item.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return (
    <svg
      aria-hidden
      viewBox="0 0 34 32"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
      style={plain ? undefined : { color: `oklch(0.7 0.15 ${hash % 360})` }}
      className={cn(
        "shrink-0",
        plain && "text-foreground",
        item.status !== "online" && "opacity-55",
        className,
      )}
    >
      {CHASSIS[CHASSIS_BY_KIND[item.machine]]}
    </svg>
  );
}

function WindowsIcon(props: ComponentProps<"svg">) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden {...props}>
      <path d="M3 3h8.5v8.5H3zm9.5 0H21v8.5h-8.5zM3 12.5h8.5V21H3zm9.5 0H21V21h-8.5z" />
    </svg>
  );
}

const groupIcons = {
  server: ServerIcon,
  mac: AppleIcon,
  windows: WindowsIcon,
  linux: LinuxIcon,
  other: MonitorIcon,
  lan: NetworkIcon,
  remote: GlobeIcon,
  offline: UnplugIcon,
  always: InfinityIcon,
  demand: LaptopIcon,
  all: ServerIcon,
};

// A new list has few samples, so they spread over the width until the history fills.
const SPARKLINE_MIN_SAMPLES = 12;

function Sparkline({ values }: { values: readonly number[] }) {
  const slots = Math.max(values.length, SPARKLINE_MIN_SAMPLES);
  const step = 86 / (slots - 1);
  const start = slots - values.length;
  const points = values
    .map((value, index) => {
      const x = ((start + index) * step).toFixed(1);
      return `${x},${(25 - Math.min(1, Math.max(0, value)) * 23).toFixed(1)}`;
    })
    .join(" ");
  const left = (start * step).toFixed(1);
  return (
    <svg
      aria-hidden
      viewBox="0 0 86 27"
      preserveAspectRatio="none"
      className="h-6 min-w-0 flex-1 text-info"
    >
      {values.length > 1 ? (
        <>
          <polygon points={`${left},27 ${points} 86,27`} fill="currentColor" fillOpacity=".16" />
          <polyline
            points={points}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </>
      ) : null}
    </svg>
  );
}

function Bar({ fraction, fill }: { fraction: number; fill: string }) {
  return (
    <span
      aria-hidden
      className="mt-1.5 block h-[3px] w-full overflow-hidden rounded-xs bg-foreground/10"
    >
      <span
        className={cn("block h-full rounded-xs", fill)}
        style={{ width: `${Math.min(100, Math.max(0, fraction * 100))}%` }}
      />
    </span>
  );
}

const STATUS_TONE = {
  online: "text-success",
  connecting: "text-muted-foreground",
  unsupported: "text-warning",
  unreachable: "text-warning",
  offline: "text-muted-foreground",
  off: "text-muted-foreground/70",
};

function StatusLabel({ item, className }: ItemProps & { className?: string }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      label={item.statusText}
      render={
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 text-xs font-medium",
            STATUS_TONE[item.status],
            className,
          )}
        />
      }
    >
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />
      <span className="truncate">{statusLabel(item, gt)}</span>
    </SharedTooltipTrigger>
  );
}

const dash = <span className="text-muted-foreground/60">–</span>;

// Rows and the column header share one template so every column lines up. The column before the
// chevron holds the on/off switch.
const GRID =
  "grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,.8fr)_2rem_0.875rem] @min-[30rem]/table:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,.85fr)_2rem_0.875rem] @min-[36rem]/table:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)_minmax(0,1.13fr)_minmax(0,1.1fr)_minmax(0,.9fr)_2rem_0.875rem] @min-[42rem]/table:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.09fr)_minmax(0,1.01fr)_minmax(0,1.03fr)_minmax(0,.88fr)_2rem_0.875rem] @min-[49rem]/table:grid-cols-[minmax(0,1.55fr)_minmax(0,1.05fr)_minmax(0,1.16fr)_minmax(0,1.05fr)_minmax(0,1.1fr)_minmax(0,.74fr)_minmax(0,.91fr)_2rem_0.875rem] @min-[54rem]/table:grid-cols-[minmax(0,1.65fr)_minmax(0,1.03fr)_minmax(0,1.19fr)_minmax(0,1.17fr)_minmax(0,1.22fr)_minmax(0,.78fr)_minmax(0,.8fr)_minmax(0,.91fr)_2rem_0.875rem]";
const SHOWN = {
  net: "hidden @min-[36rem]/table:flex",
  cpu: "hidden @min-[42rem]/table:flex",
  ram: "hidden @min-[30rem]/table:flex",
  disk: "hidden @min-[49rem]/table:flex",
  up: "hidden @min-[54rem]/table:flex",
};

export function FleetColumns({
  sort,
  onSort,
}: {
  sort: { key: ListSort; reverse: boolean };
  onSort: (key: ListSort) => void;
}) {
  const gt = useGT();
  const columns: ReadonlyArray<readonly [ListSort, string, string]> = [
    ["name", gt({ context: "column: the machine's name" })`Machine`, "flex"],
    ["status", gt({ context: "column: connection status" })`Status`, "flex"],
    ["net", gt({ context: "column: how this device reaches the machine" })`Connection`, SHOWN.net],
    ["cpu", gt({ context: "column: processor use" })`CPU`, SHOWN.cpu],
    ["ram", gt({ context: "column: memory in use" })`Memory`, SHOWN.ram],
    ["disk", gt({ context: "column: disk space in use" })`Disk`, SHOWN.disk],
    ["up", gt({ context: "column: time since the machine started" })`Uptime`, SHOWN.up],
    // Counts line up on the right edge, under the group totals. The arrow sits before the label.
    ["threads", gt`Threads`, "flex flex-row-reverse"],
  ];
  return (
    <div
      className={cn(
        "sticky top-0 z-1 hidden h-9 items-center gap-x-2.5 border-b border-border/60 bg-background px-3 text-xs font-medium text-muted-foreground @min-[30rem]/table:grid",
        GRID,
      )}
    >
      {columns.map(([key, label, className]) => {
        const sorted = sort.key === key;
        const Arrow = sorted && sort.reverse !== (key === "name") ? ArrowUpIcon : ArrowDownIcon;
        return (
          <button
            key={key}
            type="button"
            aria-label={gt`Sort by ${{ column: label }}`}
            aria-pressed={sorted}
            onClick={() => onSort(key)}
            className={cn(
              "group/column h-full min-w-0 cursor-pointer items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
              className,
              sorted && "text-foreground",
            )}
          >
            <span className="truncate">{label}</span>
            <Arrow
              aria-hidden
              className={cn(
                "size-3 shrink-0 text-success",
                !sorted && "invisible group-hover/column:visible",
              )}
            />
          </button>
        );
      })}
    </div>
  );
}

export function GroupBand({
  group,
  items,
  open,
  onToggle,
}: {
  group: EnvironmentGroupKey;
  items: readonly EnvironmentListItem[];
  open: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  const Icon = groupIcons[group];
  const online = items.filter((item) => item.status === "online").length;
  const active = items.reduce((sum, item) => sum + (item.active ?? 0), 0);
  const threads = items.reduce((sum, item) => sum + (item.threads ?? 0), 0);
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="flex h-10 w-full cursor-pointer items-center gap-2.5 border-b border-border/60 bg-muted/40 px-3 text-left text-xs text-muted-foreground outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <span className="flex w-7 shrink-0 justify-center">
        <Icon className="size-4 text-foreground/80" />
      </span>
      <span className="truncate text-sm font-medium text-foreground">{groupLabel(group, gt)}</span>
      <span className="shrink-0 tabular-nums">{gt`${{ online }} / ${{ total: items.length }} online`}</span>
      <SharedTooltipTrigger
        label={gt`Running / total threads`}
        render={
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-primary tabular-nums" />
        }
      >
        <GitBranchIcon aria-hidden className="size-3.5" />
        {active}
        <span className="text-muted-foreground">/ {threads}</span>
      </SharedTooltipTrigger>
      {/* Keeps the totals over the Threads column, clear of the switch column. */}
      <span aria-hidden className="w-8 shrink-0" />
      <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0", open && "rotate-90")} />
    </button>
  );
}

/**
 * One machine. Its picture, when it has one, fades in behind the name. `power` is the on/off
 * switch: it sits over the row, because a button cannot hold another control.
 */
export function FleetRow({
  item,
  wallpaper,
  power,
  expanded,
  onToggle,
}: ItemProps & {
  wallpaper: string | null;
  power?: ReactNode;
  expanded: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  const online = item.status === "online";
  const live = online ? item.resources : null;
  const RouteIcon = item.route ? routeIcons[item.route] : UnplugIcon;
  const disk = diskUsedFraction(live);
  const cores = item.cores;
  const subtitle = [
    item.os ?? gt`Unknown OS`,
    cores === null
      ? null
      : gt`${plural(
          { count: cores },
          { one: part`${{ count: cores }} core`, other: part`${{ count: cores }} cores` },
        )}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const row = (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className={cn(
        "grid min-h-15 w-full cursor-pointer items-center gap-x-2.5 px-3 py-2 text-left text-xs leading-tight tabular-nums outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        GRID,
        expanded && "bg-muted/40",
        wallpaper && "relative isolate",
      )}
    >
      {wallpaper ? (
        <img
          alt=""
          src={wallpaper}
          className={cn(
            "pointer-events-none absolute inset-y-0 left-0 -z-10 h-full w-1/2 mask-r-from-20% object-cover",
            online ? "opacity-45 dark:opacity-60" : "opacity-25 grayscale",
          )}
        />
      ) : null}
      <span className="flex min-w-0 items-center gap-2.5">
        <DeviceGlyph item={item} plain={wallpaper !== null} className="w-7" />
        <span
          className={cn("min-w-0", wallpaper && "dark:text-shadow-black/70 dark:text-shadow-sm")}
        >
          <span className="flex min-w-0 items-center gap-1 text-sm font-medium text-foreground">
            <span className="truncate">{item.label}</span>
            {item.pinned ? (
              <PinIcon
                role="img"
                aria-label={gt({ context: "a machine that is pinned to the top of lists" })`Pinned`}
                className="size-3 shrink-0 fill-current text-muted-foreground"
              />
            ) : null}
          </span>
          <span
            className={cn(
              "mt-0.5 block truncate text-2xs",
              wallpaper ? "text-foreground/80" : "text-muted-foreground",
            )}
          >
            {subtitle}
          </span>
        </span>
      </span>
      <StatusLabel item={item} />
      <span className={cn("min-w-0 items-center gap-1.5", SHOWN.net)}>
        {online ? (
          <>
            <RouteIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0">
              <span className="block truncate">
                {item.route ? routeLabel(item.route, gt) : gt`Connected`}
              </span>
              {item.routeDetail ? (
                <span className="mt-0.5 block truncate text-2xs text-muted-foreground">
                  {item.routeDetail}
                </span>
              ) : null}
            </span>
          </>
        ) : (
          <span className="truncate text-2xs text-muted-foreground">{item.seenLabel ?? "–"}</span>
        )}
      </span>
      <span className={cn("min-w-0 items-center gap-1.5", SHOWN.cpu)}>
        {live?.cpuUtilization == null ? (
          dash
        ) : (
          <>
            <span className="w-10 shrink-0">{percent(live.cpuUtilization)}</span>
            <Sparkline values={item.cpuHistory} />
          </>
        )}
      </span>
      <span className={cn("min-w-0 flex-col justify-center", SHOWN.ram)}>
        {live ? (
          <>
            <span className="block truncate">
              {gigabytes(live.totalMemoryBytes - live.availableMemoryBytes, 1)}{" "}
              <span className="text-2xs text-muted-foreground">
                / {gigabytes(live.totalMemoryBytes)} GB
              </span>
            </span>
            <Bar
              fraction={1 - live.availableMemoryBytes / Math.max(1, live.totalMemoryBytes)}
              fill="bg-warning"
            />
          </>
        ) : item.memoryBytes === null ? (
          dash
        ) : (
          <span className="text-2xs text-muted-foreground">{gigabytes(item.memoryBytes)} GB</span>
        )}
      </span>
      <span className={cn("min-w-0 flex-col justify-center", SHOWN.disk)}>
        {disk === null ? (
          dash
        ) : (
          <>
            <span className="block truncate">{percent(disk)}</span>
            <Bar fraction={disk} fill="bg-muted-foreground/70" />
          </>
        )}
      </span>
      <span className={cn("min-w-0 items-center", SHOWN.up)}>
        <span className="truncate">
          {live?.uptimeSeconds === undefined ? dash : uptimeLabel(live.uptimeSeconds, gt)}
        </span>
      </span>
      <span className="flex min-w-0 items-baseline justify-end gap-1 text-muted-foreground">
        {item.threads === null ? (
          dash
        ) : (
          <>
            <span
              className={cn(
                item.active ? "text-sm font-semibold text-primary" : "text-muted-foreground/70",
              )}
            >
              {item.active ?? "–"}
            </span>
            / {item.threads}
          </>
        )}
      </span>
      <span aria-hidden />
      <ChevronRightIcon
        aria-hidden
        className={cn("size-3.5 justify-self-end text-muted-foreground", expanded && "rotate-90")}
      />
    </button>
  );
  return (
    <div className="relative">
      {row}
      {power ? (
        <span className="absolute inset-y-0 right-9 flex w-8 items-center justify-center">
          {power}
        </span>
      ) : null}
    </div>
  );
}

/** A machine's details, below its row. */
export function EnvironmentDetail({
  item,
  wallpaper,
  wallpaperControls,
  row,
  onAlways,
  onPin,
}: ItemProps & {
  wallpaper: string | null;
  wallpaperControls: ReactNode;
  /** Connection controls of a saved environment. This machine itself has none. */
  row?: ComponentProps<typeof EnvironmentRow> | undefined;
  onAlways: (always: boolean) => void;
  onPin: (pinned: boolean) => void;
}) {
  const gt = useGT();
  const live = item.status === "online" ? item.resources : null;
  const disk = diskUsedFraction(live);
  const facts = [
    item.os ?? gt`Unknown OS`,
    item.arch,
    item.cores === null
      ? null
      : gt`${plural(
          { count: item.cores },
          { one: part`${{ count: item.cores }} core`, other: part`${{ count: item.cores }} cores` },
        )}`,
    item.memoryBytes === null ? null : gt`${{ size: gigabytes(item.memoryBytes) }} GB RAM`,
  ];
  const load = live
    ? [
        gt`${{ size: gigabytes(live.availableMemoryBytes, 1) }} GB free`,
        live.cpuUtilization === null ? null : gt`${{ percent: percent(live.cpuUtilization) }} CPU`,
        disk === null ? null : gt`${{ percent: percent(disk) }} disk used`,
        live.uptimeSeconds === undefined
          ? null
          : gt`Up ${{ duration: uptimeLabel(live.uptimeSeconds, gt) }}`,
      ]
    : [item.seenLabel];
  return (
    <div className="grid gap-x-6 gap-y-4 border-t border-border/60 bg-muted/20 px-4 py-4 text-xs @min-[42rem]/table:grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)_minmax(0,1fr)] @min-[42rem]/table:items-start">
      <div className="min-w-0">
        {wallpaper ? (
          <img
            alt={gt`${{ label: item.label }} wallpaper`}
            src={wallpaper}
            className="aspect-video w-full rounded-md object-cover"
          />
        ) : (
          <div className="grid aspect-video w-full place-items-center rounded-md bg-muted/60">
            <DeviceGlyph item={item} className="w-1/3" />
          </div>
        )}
        <div className="mt-2">{wallpaperControls}</div>
      </div>
      <div className="grid min-w-0 gap-1.5 text-muted-foreground">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 text-base font-medium text-foreground">
            <span className="truncate">{item.label}</span>
            <StatusLabel item={item} />
          </h3>
          {row?.children ? (
            <span className="flex shrink-0 items-center gap-1">{row.children}</span>
          ) : null}
        </div>
        <p>{facts.filter(Boolean).join(" · ")}</p>
        <p className="tabular-nums">{load.filter(Boolean).join(" · ") || item.statusText}</p>
        {item.latestThread === null ? null : (
          <p className="mt-1.5 flex min-w-0 items-center gap-1.5 text-primary">
            <GitBranchIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">
              {item.active
                ? gt`${{ count: item.active }} running · ${{ title: item.latestThread }}`
                : gt`Last thread · ${{ title: item.latestThread }}`}
            </span>
          </p>
        )}
        {row ? <div className="mt-1.5 min-w-0">{row.subtitle}</div> : null}
        {row?.below}
      </div>
      <div className="grid min-w-0 gap-2.5">
        {row ? null : (
          // A saved machine has its pin button on the title line. This machine has no controls.
          <label className="flex items-center justify-between gap-2">
            <span>
              {gt({ context: "a machine that is pinned to the top of lists" })`Pinned`}
              <span className="mt-0.5 block text-2xs text-muted-foreground">
                {gt`Show this machine first in every list.`}
              </span>
            </span>
            <Switch
              size="sm"
              aria-label={gt({ context: "a machine that is pinned to the top of lists" })`Pinned`}
              checked={item.pinned}
              onCheckedChange={onPin}
            />
          </label>
        )}
        <label className="flex items-center justify-between gap-2">
          <span>
            {gt`Always online`}
            <span className="mt-0.5 block text-2xs text-muted-foreground">
              {gt`Show Unreachable when this machine disconnects.`}
            </span>
          </span>
          <Switch
            size="sm"
            aria-label={gt`Always online`}
            checked={item.always}
            onCheckedChange={onAlways}
          />
        </label>
      </div>
      {row?.detail ? <div className="col-span-full min-w-0">{row.detail}</div> : null}
    </div>
  );
}
