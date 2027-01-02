import { bidiTitle } from "../../lib/bidi.ts";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";
import * as Mount from "effect/ui/Mount";
import type { PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { msg, plural, part as gtPart, n } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  AppWindow,
  ArrowRight,
  ArrowUpDown,
  Check,
  CircleQuestionMark,
  ClockAlert,
  Cloud,
  FoldVertical,
  Globe,
  Maximize,
  Minus,
  Plus,
  Search,
  TriangleAlert,
  UnfoldVertical,
  X,
} from "lucide";

import { isElectron } from "../../lib/desktop.ts";
import type { EnvironmentEntry } from "../../services/Environments.ts";
import { Button, Input, LucideIcon, Menu, Popover } from "../../ui/index.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";
import { accessLevelLabel, AGENTS_ACCESS_LEVELS } from "./AgentsScopes.ts";
import { formatAccessTimestamp } from "./AgentsSettingsUi.ts";
import {
  FLEET_CLIENT_NODE_ID,
  fleetLinkAction,
  fleetLinkBackOffered,
  fleetMoreNodeId,
  fleetNameMatches,
  fleetNeighborhood,
  fleetSearch,
  fleetStackPartial,
  fleetSummary,
  fleetTwoWayLinks,
  isLinkEdge,
  isRouteEdge,
  layoutFleetGraph,
  type FleetDirection,
  linkNeedsAttention,
  linkTroubleRank,
  worseLinkHealth,
  type FleetEnvironmentNode,
  type FleetFocus,
  type FleetFoldGroup,
  type FleetGraph,
  type FleetLinkAction,
  type FleetLinkEdge,
  type FleetNode,
  type FleetRouteState,
  type FleetStack,
} from "@t3tools/client-runtime/environments-map";
import {
  MAP_ITEM_ATTRIBUTE,
  MAP_PAN_ATTRIBUTE,
  TrackMapGestures,
} from "./connections/mapGestures.ts";
import type { MapGesture } from "./connections/mapGestures.ts";
import {
  savedStatus,
  shownHostVersion,
  transportText,
} from "./connections/savedEnvironmentView.ts";

// Port of apps/web's EnvironmentsMap and EnvironmentsMapDetails over the same graph and layout
// logic (@t3tools/client-runtime/environments-map): routes, links, stacks, drag-to-link and details.

const ACCESS_LEVELS = AuthMcpClientAccess.literals;
const ARROW_ROVE: Partial<Record<string, FleetDirection>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

/** Each machine button on the map, keyed by its node id, so arrow keys can move focus to it. */
export const MapNodeRef = Html.ref("EnvironmentsMapNode", "button");
const accessLevel = (access: string) => ACCESS_LEVELS.findIndex((level) => level === access);
const ACCESS_STROKE_WIDTHS = [1.25, 1.75, 2.25, 2.75, 3.5];
const ACCESS_STROKE_OPACITIES = [0.4, 0.5, 0.62, 0.76, 0.9];
const BASE_SCALE = 1.15;
const CANVAS_MIN_HEIGHT = 180;
const CANVAS_MAX_HEIGHT = 840;
const LINK_DRAG_TYPE = "application/x-t3-environment-link";
const SECTION = "px-3 py-3 sm:px-4";
const APPEAR =
  "transition-opacity duration-200 ease-out starting:opacity-0 motion-reduce:transition-none";
const NODE =
  "absolute flex cursor-pointer items-center text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background";

const ROUTE_STYLES: Record<
  FleetRouteState,
  { readonly wire: string; readonly width: number; readonly dash?: string; readonly pill: string }
> = {
  "in-use": {
    wire: "text-success",
    width: 1.75,
    pill: "border-success/70 font-medium text-foreground",
  },
  standby: { wire: "text-muted-foreground/60", width: 1, pill: "border-border" },
  trying: { wire: "text-warning", width: 1, dash: "1 4", pill: "border-warning/60" },
  down: { wire: "text-muted-foreground/60", width: 1, dash: "4 4", pill: "border-dashed" },
  idle: { wire: "text-muted-foreground/40", width: 1, dash: "4 4", pill: "border-dashed" },
  refused: {
    wire: "text-destructive/80",
    width: 1,
    dash: "4 4",
    pill: "border-dashed border-destructive/60 text-destructive",
  },
  offered: { wire: "text-muted-foreground/50", width: 1, dash: "1 4", pill: "border-dotted" },
};

const healthDash = (health: PeerLinkHealth) =>
  health.kind === "expired"
    ? "1 5"
    : health.kind === "failing"
      ? "8 3 1 3"
      : health.kind === "unreachable"
        ? "5 4"
        : undefined;

export function healthTone(health: PeerLinkHealth): string {
  if (health.kind === "expired" || health.kind === "failing") return "text-destructive";
  if (health.kind === "unreachable") return "text-muted-foreground";
  return health.expiresInDays === null ? "text-foreground/70" : "text-warning";
}

const healthBorder = (health: PeerLinkHealth) =>
  health.kind === "expired"
    ? "border-dotted border-destructive/70"
    : health.kind === "failing"
      ? "border-destructive/70"
      : health.kind === "unreachable"
        ? "border-dashed border-foreground/35"
        : health.expiresInDays === null
          ? "border-border"
          : "border-warning/70";

export function healthLabel(health: PeerLinkHealth, m: Messages): string {
  switch (health.kind) {
    case "expired":
      return m(msg({ context: "status of a link between two machines" })`Expired`);
    case "unreachable":
      return m(msg("Not answering"));
    case "failing":
      return m(msg({ context: "status of a link between two machines" })`Failing`);
    case "reachable":
      return health.expiresInDays === null
        ? m(msg("Reachable"))
        : m(
            msg`${plural({ days: health.expiresInDays }, { one: gtPart`Expires in ${{ days: health.expiresInDays }} day`, other: gtPart`Expires in ${{ days: health.expiresInDays }} days` })}`,
          );
  }
}

/** apps/web's peerLinkStatusText: a link's health in a sentence. */
export const peerLinkStatusText = (health: PeerLinkHealth, m: Messages) =>
  health.kind === "expired"
    ? m(msg("Expired. Link it again with a new pairing code."))
    : health.kind === "unreachable"
      ? (health.detail ?? m(msg("Not answering right now.")))
      : health.kind === "failing"
        ? health.detail
        : health.expiresInDays !== null
          ? m(
              msg`${plural({ days: health.expiresInDays }, { one: gtPart`Expires in ${{ days: health.expiresInDays }} day. Link it again to renew.`, other: gtPart`Expires in ${{ days: health.expiresInDays }} days. Link it again to renew.` })}`,
            )
          : m(msg("Reachable"));

const svgEl = <M>(h: Html.H<M>, name: string, attrs: Readonly<Record<string, string>>) =>
  h.el(name).attrs(attrs);

/** Five rising bars, filled up to the access a link grants. */
const AccessMeter = <M>(h: Html.H<M>, access: string, tone = "text-foreground/70") =>
  h
    .el("svg")
    .attrs({ "aria-hidden": "true", viewBox: "0 0 19 12", class: `h-3 w-[19px] shrink-0 ${tone}` })
    .children(
      ACCESS_LEVELS.map((step, index) =>
        svgEl(h, "rect", {
          x: String(index * 4),
          y: String(8 - index * 2),
          width: "3",
          height: String(4 + index * 2),
          rx: "0.75",
          fill: "currentColor",
          opacity: index <= accessLevel(access) ? "1" : "0.22",
        }).key(step),
      ),
    );

const HealthGlyph = <M>(h: Html.H<M>, health: PeerLinkHealth) => {
  const tone = healthTone(health);
  if (health.kind === "expired") return LucideIcon(h, X, { size: 12 }).attr("class", tone);
  if (health.kind === "failing")
    return LucideIcon(h, TriangleAlert, { size: 12 }).attr("class", tone);
  if (health.kind === "unreachable") {
    return h.span
      .attr("aria-hidden", "true")
      .class("size-2 rounded-full border border-muted-foreground");
  }
  return health.expiresInDays === null
    ? h.span.attr("aria-hidden", "true").class("size-2 rounded-full bg-success")
    : LucideIcon(h, ClockAlert, { size: 12 }).attr("class", tone);
};

const clientLabel = (m: Messages) => (isElectron ? m(msg("This device")) : m(msg("This browser")));

function routeKindLabel(kind: string, m: Messages): string {
  switch (kind) {
    case "relay":
      return "T3 Connect";
    case "loopback":
      return m(msg("This device"));
    case "lan":
      return "LAN";
    case "tailnet":
      return "Tailscale";
    case "vpn":
      return "VPN";
    case "ssh":
      return "SSH";
    default:
      return m(msg({ context: "kind of network route: a public internet address" })`Public`);
  }
}

function routeStateLabel(state: FleetRouteState, m: Messages): string {
  switch (state) {
    case "in-use":
      return m(msg("In use"));
    case "standby":
      return m(msg({ context: "a network route that is saved but not carrying traffic" })`Standby`);
    case "trying":
      return m(msg("Connecting"));
    case "down":
      return m(msg("Not connected"));
    case "idle":
      return m(msg("Not in use"));
    case "refused":
      return m(msg("Sign-in refused"));
    case "offered":
      return m(msg("Not added"));
  }
}

function connectionStateText(
  node: FleetEnvironmentNode,
  refused: boolean,
  awaitingApproval: boolean,
  m: Messages,
) {
  if (!node.enabled && node.phase !== "unsupported") {
    return m(msg({ context: "environment switched off" })`Off`);
  }
  if (refused) return m(msg("Sign-in refused"));
  switch (node.phase) {
    case "connected":
      return m(msg("Connected"));
    case "connecting":
      return m(msg("Connecting…"));
    case "reconnecting":
      return awaitingApproval ? m(msg("Waiting for approval")) : m(msg("Reconnecting…"));
    case "unsupported":
      return m(msg("Client not supported"));
    case "error":
      return m(msg("Connection failed"));
    case "offline":
      return m(msg("Offline"));
    case "available":
      return m(msg("Not connected"));
  }
}

function environmentStatusText(
  node: FleetEnvironmentNode,
  refused: boolean,
  awaitingApproval: boolean,
  linkCount: number,
  m: Messages,
) {
  if (node.phase !== "connected") return connectionStateText(node, refused, awaitingApproval, m);
  switch (node.outgoing) {
    case "loading":
      return m(msg("Loading links…"));
    case "error":
      return m(msg("Links could not be loaded"));
    case "off":
      return m(msg("Linked environments is off"));
    case "unknown":
      return m(msg("Links not readable from here"));
    case "loaded":
      return m(
        msg`${plural({ count: linkCount }, { "=0": "No links out", one: gtPart`${n} link out`, other: gtPart`${n} links out` })}`,
      );
  }
}

function connectAvailabilityText(
  availability: Extract<FleetNode, { kind: "connect" }>["availability"],
  m: Messages,
) {
  switch (availability) {
    case "online":
      return m(msg("Relay online"));
    case "offline":
      return m(msg("Relay offline"));
    case "checking":
      return m(msg("Checking relay status…"));
    case "error":
      return m(msg("Relay status unavailable"));
  }
}

const linkSummary = (edge: FleetLinkEdge, m: Messages) =>
  `${accessLevelLabel(edge.link.access, m)}, ${healthLabel(edge.health, m)}`;

function linkName(
  edge: FleetLinkEdge,
  back: FleetLinkEdge | undefined,
  labelOf: (id: string) => string,
  m: Messages,
) {
  const source = labelOf(edge.from);
  const target = labelOf(edge.to);
  return back === undefined
    ? m(msg`Link from ${{ source }} to ${{ target }}: ${{ summary: linkSummary(edge, m) }}`)
    : m(
        msg`Two-way link between ${{ source }} and ${{ target }}, ${{ access: accessLevelLabel(edge.link.access, m) }}. ${{ source }} to ${{ target }}: ${{ forward: healthLabel(edge.health, m) }}. ${{ target }} to ${{ source }}: ${{ back: healthLabel(back.health, m) }}`,
      );
}

const needsCodeText = (count: number, m: Messages) =>
  m(
    msg`${plural({ count }, { one: gtPart`${n} machine needs a pairing code`, other: gtPart`${n} machines each need a pairing code` })}`,
  );

/** What dropping on `target` would do, as apps/web's drag hint says it. */
export function actionText(action: FleetLinkAction | null, target: string, m: Messages): string {
  if (action === null) return m(msg("Cannot link to this"));
  if (action.kind === "code-only") return needsCodeText(action.machineIds.length, m);
  if (action.kind === "batch") {
    return m(
      msg`${plural({ count: action.environmentIds.length }, { one: gtPart`Link to ${n} machine`, other: gtPart`Link to ${n} machines` })}`,
    );
  }
  const { offer } = action;
  if (offer === null) return m(msg("Cannot link to this"));
  if (offer.path === "pairing-code") {
    return offer.renews
      ? m(msg`Renew link to ${{ target }} with a pairing code`)
      : m(msg`Link to ${{ target }} with a pairing code`);
  }
  return offer.renews ? m(msg`Renew link to ${{ target }}`) : m(msg`Link to ${{ target }}`);
}

function foldGroupLabel(group: FleetFoldGroup, m: Messages): string {
  switch (group) {
    case "offline":
      return m(msg("Offline"));
    case "off":
      return m(
        msg({ context: "environments the user has switched off in this app" })`Switched off`,
      );
    case "update":
      return m(
        msg({ context: "environments running a version this app cannot talk to" })`Need an update`,
      );
    case "not-added":
      return m(msg("Not added"));
  }
}

const phaseDot = (phase: string) =>
  phase === "connected"
    ? "bg-success"
    : phase === "connecting" || phase === "reconnecting"
      ? "bg-warning"
      : phase === "error"
        ? "bg-destructive"
        : "bg-muted-foreground/50";

/** A `code-only` drop: none of its machines can be linked in one go from here. */
export type CodeOnlyDrop = Extract<FleetLinkAction, { kind: "code-only" }>;

export interface FleetMapOptions<M, RS, RC = never> {
  readonly graph: FleetGraph;
  readonly stacks: ReadonlyArray<FleetStack>;
  readonly environments: ReadonlyArray<EnvironmentEntry>;
  readonly selection: FleetFocus | null;
  /** Machines ticked for a batch link (Shift-click, Shift-drag, Space). */
  readonly ticked: ReadonlySet<string>;
  readonly query: string;
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
  readonly helpOpen: boolean;
  /** The environment a link handle is being dragged from, and the machine it is over. */
  readonly drag: { readonly sourceId: string; readonly overId: string | null } | null;
  readonly dropped: CodeOnlyDrop | null;
  readonly droppedMenuOpen: boolean;
  /** The link being forgotten, by edge id. */
  readonly forgetting: string | null;
  /** Machines a stack's details list narrows to. */
  readonly stackQuery: string;
  readonly connectProblem: { readonly message: string; readonly onRetry: M } | null;
  readonly onSelect: (focus: FleetFocus | null) => M;
  readonly onTick: (ids: ReadonlyArray<string>) => M;
  /** The machine that holds the map's tab stop. */
  readonly roving: string;
  readonly onRove: (id: string) => M;
  readonly onArrow: (id: string, direction: FleetDirection) => M;
  readonly onLink: (sourceId: string, targetId: string | null) => M;
  readonly onLinkSeveral: (sourceId: string) => M;
  readonly onLinkOne: (sourceId: string, targetId: string) => M;
  readonly onDragStart: (sourceId: string) => M;
  readonly onDragOver: (targetId: string | null) => M;
  readonly onDragEnd: M;
  readonly onDismissDropped: M;
  readonly onDroppedMenu: (open: boolean) => M;
  readonly onToggleStack: (stackId: string) => M;
  readonly onStackQuery: (value: string) => M;
  readonly onQuery: (value: string) => M;
  readonly onZoomIn: M;
  readonly onZoomOut: M;
  readonly onFit: M;
  readonly onGesture: (gesture: MapGesture) => M;
  readonly onDeselect: M;
  readonly onClearTicked: M;
  readonly onHelp: (open: boolean) => M;
  readonly onForget: (edge: FleetLinkEdge) => M;
  readonly onLinkBack: (edge: FleetLinkEdge) => M;
  /** Pairs with a machine seen only through a link, as that machine and at its address. */
  readonly onAddEnvironment: (target: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly host: string | null;
  }) => M;
  readonly onReconnect: (environmentId: EnvironmentId) => M;
  /** Loads the page again, the only recovery from a T3 Connect sign-in that never loaded. */
  readonly onReload: M;
  /** The server version an environment reports, for its details header. */
  readonly versionOf: (environmentId: EnvironmentId) => string | null;
  /** The list's own row for a saved environment, or null. */
  readonly renderSaved: (environmentId: EnvironmentId) => View.Content<M, RS> | null;
  /** A T3 Connect machine's add row, or null. */
  readonly renderConnect: (environmentId: EnvironmentId) => View.Content<M, RC> | null;
  readonly m: Messages;
}

const entryOf = (
  options: { readonly environments: ReadonlyArray<EnvironmentEntry> },
  node: FleetNode,
) =>
  node.kind === "environment"
    ? options.environments.find((entry) => entry.environmentId === node.environmentId)
    : undefined;

/** apps/web's EnvironmentsMap: toolbar, canvas, legend and the details of what is selected. */
export const ConnectionsMap = <M, RS = never, RC = never>(
  h: Html.H<M>,
  options: FleetMapOptions<M, RS, RC>,
) => {
  const { graph, stacks, m } = options;
  const layout = layoutFleetGraph(graph, stacks);
  const tabStop = layout.nodes.has(options.roving) ? options.roving : FLEET_CLIENT_NODE_ID;
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const labelOf = (id: string) => nodeById.get(id)?.label ?? "";
  const links = graph.edges.filter(isLinkEdge);
  const routeEdges = graph.edges.filter(isRouteEdge);
  const pairs = fleetTwoWayLinks(graph);
  const backOf = (edge: FleetLinkEdge) => {
    const pair = pairs.get(edge.id);
    return pair === undefined ? undefined : pair.forward.id === edge.id ? pair.back : pair.forward;
  };
  // Either half of a two-way link is drawn as one line, the one its pair names first.
  const drawnLinks = links.filter((edge) => {
    const pair = pairs.get(edge.id);
    return pair === undefined || pair.forward.id === edge.id;
  });
  const focus = options.drag === null ? options.selection : null;
  const lit = focus === null ? null : fleetNeighborhood(graph, stacks, focus);
  const matches = options.query.trim() === "" ? null : new Set(fleetSearch(graph, options.query));
  const dimNode = (id: string) =>
    (matches !== null && !matches.has(id)) || (lit !== null && !lit.nodes.has(id));
  const fade = (dimmed: boolean) => (dimmed ? "opacity-30" : "");
  const isSelected = (kind: FleetFocus["kind"], id: string) =>
    options.selection?.kind === kind && options.selection.id === id;
  const scale = BASE_SCALE * options.zoom;
  const canvasHeight = Math.min(
    CANVAS_MAX_HEIGHT,
    Math.max(CANVAS_MIN_HEIGHT, Math.round(layout.height * scale + 60)),
  );
  const translateY = Math.max(20, (canvasHeight - layout.height * scale) / 2);
  const grid = 24 * scale;
  const summary = fleetSummary(graph);
  const attention = links.filter((edge) => linkNeedsAttention(edge.health)).length;
  const dragAction = (targetId: string) =>
    options.drag === null
      ? null
      : fleetLinkAction(graph, stacks, options.ticked, options.drag.sourceId, targetId);
  const dropTarget = (
    element: Html.Element<M, never, Html.Events, HTMLButtonElement, "button">,
    id: string,
  ) =>
    element
      .dropTarget({ accepts: [LINK_DRAG_TYPE], dropEffect: "link" })
      .on("dragenter", () => options.onDragOver(id))
      .on("drop", ({ data }) => {
        const sourceId = data[LINK_DRAG_TYPE];
        return sourceId === undefined || sourceId === id ? undefined : options.onLink(sourceId, id);
      });
  const nodeClick = (id: string) => (event: { readonly shift: boolean }) =>
    event.shift
      ? options.onTick([id])
      : options.onSelect(isSelected("node", id) ? null : { kind: "node", id });

  const toolbar = h.div
    .class(
      "flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-t-xl border-b border-border/60 bg-background/50 px-3 py-1.5",
    )
    .children(
      h.div.class("w-48").children(
        h.div
          .class(
            "relative inline-flex h-7 w-full min-w-0 items-center rounded-[var(--control-radius)] border border-input bg-background text-sm text-foreground shadow-xs/5 dark:bg-input/32",
          )
          .children(
            h.span
              .class("flex shrink-0 items-center ps-2 text-muted-foreground")
              .children(LucideIcon(h, Search, { size: 16 })),
            h.input
              .attr("type", "search")
              .attr("aria-label", m(msg("Find a machine on the map")))
              .attr("placeholder", m(msg("Find a machine")))
              .attr("spellcheck", "false")
              .attr("autocomplete", "off")
              .class(
                "h-6.5 w-full min-w-0 rounded-[inherit] bg-transparent px-[calc(--spacing(2.5)-1px)] text-sm leading-6.5 outline-none placeholder:text-placeholder",
              )
              .value(options.query)
              .on("input", ({ value }) => options.onQuery(value))
              // Enter and Escape that belong to an IME must not drive the map.
              .on("keydown", ({ key, composing }) => {
                if (composing) return undefined;
                if (key === "Enter") {
                  const first = graph.nodes.find((node) => matches?.has(node.id) === true);
                  if (first === undefined) return undefined;
                  const stack = stacks.find(
                    (entry) => !entry.expanded && entry.memberIds.includes(first.id),
                  );
                  return options.onSelect(
                    stack === undefined
                      ? { kind: "node", id: first.id }
                      : { kind: "stack", id: stack.id },
                  );
                }
                return key === "Escape" && options.query !== "" ? options.onQuery("") : undefined;
              }),
          ),
      ),
      h.p
        .attr("role", "status")
        .class("min-w-0 text-2xs text-muted-foreground")
        .children(
          options.drag !== null
            ? options.drag.overId === null
              ? m(msg("Drop on a machine to link"))
              : actionText(dragAction(options.drag.overId), labelOf(options.drag.overId), m)
            : matches === null
              ? null
              : matches.size === 0
                ? m(msg("No machine by that name"))
                : m(
                    msg({
                      context: "how many machines a search by name found",
                    })`${plural({ count: matches.size }, { one: gtPart`${n} match`, other: gtPart`${n} matches` })}`,
                  ),
        ),
      h.div.class("ml-auto flex items-center gap-2").children(
        options.ticked.size > 0
          ? h.span.class("flex items-center gap-2 text-xs").children(
              h.span.class("text-muted-foreground").children(
                m(
                  msg({
                    context: "how many machines are selected on a map",
                  })`${plural({ count: options.ticked.size }, { one: gtPart`${n} selected`, other: gtPart`${n} selected` })}`,
                ),
              ),
              Button(h, {
                size: "xs",
                variant: "ghost-muted",
                onPress: options.onClearTicked,
              }).children(m(msg({ context: "clears the selection of machines" })`Clear`)),
            )
          : null,
        HelpPopover(h, options),
      ),
    );

  const columns = layout.columns.map((column) =>
    h.p
      .key(`column:${column.id}`)
      .attr("aria-hidden", "true")
      .class("absolute top-0 whitespace-nowrap text-2xs font-medium text-muted-foreground")
      .attr("style", `left:${column.x}px`)
      .children(
        column.id === "client"
          ? m(msg("This app"))
          : column.id === "environments"
            ? m(msg("Environments"))
            : m(msg("Linked machines")),
      ),
  );

  const routeLit = (edge: { readonly id: string }) => lit === null || lit.edges.has(edge.id);
  const linkLit = (edge: FleetLinkEdge) =>
    lit !== null &&
    (lit.edges.has(edge.id) ||
      (pairs.get(edge.id) !== undefined && lit.edges.has(backOf(edge)?.id ?? "")));

  const lines = h
    .el("svg")
    .attrs({
      class: "absolute top-0 left-0 overflow-visible",
      width: String(layout.width),
      height: String(layout.height),
      fill: "none",
      "stroke-linecap": "round",
    })
    .children(
      routeEdges.map((edge) => {
        const geometry = layout.routes.get(edge.id);
        if (geometry === undefined) return null;
        const style = ROUTE_STYLES[edge.state];
        return svgEl(h, "path", {
          d: geometry.d,
          stroke: "currentColor",
          "stroke-width": String(style.width),
          ...(style.dash === undefined ? {} : { "stroke-dasharray": style.dash }),
          class: `${style.wire} ${fade(!routeLit(edge))}`,
        }).key(edge.id);
      }),
      stacks.flatMap((stack) => {
        const geometry = layout.stacks.get(stack.id);
        if (geometry === undefined) return [];
        return geometry.lines.map((line) => {
          if (line.access === null) {
            return svgEl(h, "path", {
              d: line.d,
              stroke: "currentColor",
              "stroke-width": "1",
              "stroke-dasharray": "4 4",
              class: ROUTE_STYLES.idle.wire,
            }).key(`${stack.id}:routes`);
          }
          const level = accessLevel(line.access);
          return h
            .el("g")
            .key(`${stack.id}:${line.sourceId}`)
            .attrs({
              class: "text-foreground",
              opacity: String(ACCESS_STROKE_OPACITIES[level] ?? 0.6),
            })
            .children(
              svgEl(h, "path", {
                d: line.d,
                stroke: "currentColor",
                "stroke-width": String(ACCESS_STROKE_WIDTHS[level] ?? 2),
              }),
              line.arrow === null
                ? null
                : svgEl(h, "path", {
                    d: `M${line.arrow.x - 8} ${line.arrow.y - 4.5}L${line.arrow.x} ${line.arrow.y}L${line.arrow.x - 8} ${line.arrow.y + 4.5}Z`,
                    fill: "currentColor",
                  }),
            );
        });
      }),
      drawnLinks.map((edge) => {
        const geometry = layout.links.get(edge.id);
        if (geometry === undefined) return null;
        const selected = isSelected("edge", edge.id) || isSelected("edge", backOf(edge)?.id ?? "");
        const level = accessLevel(edge.link.access);
        const back = backOf(edge);
        const parts: ReadonlyArray<
          readonly [string, { x: number; y: number; dir: 1 | -1 }, PeerLinkHealth]
        > =
          geometry.twoWay !== null && back !== undefined
            ? [
                [geometry.twoWay.forward, geometry.arrow, edge.health],
                [geometry.twoWay.back, geometry.twoWay.backArrow, back.health],
              ]
            : [[geometry.d, geometry.arrow, edge.health]];
        return h
          .el("g")
          .key(edge.id)
          .attrs({
            class: `pointer-events-none ${fade(lit !== null && !linkLit(edge))}`,
            opacity:
              linkLit(edge) || selected ? "1" : String(ACCESS_STROKE_OPACITIES[level] ?? 0.6),
          })
          .children(
            parts.map(([d, arrow, health]) =>
              h
                .el("g")
                .key(d)
                .attrs({
                  class: selected
                    ? "text-primary"
                    : linkNeedsAttention(health)
                      ? healthTone(health)
                      : "text-foreground",
                })
                .children(
                  svgEl(h, "path", {
                    d,
                    stroke: "currentColor",
                    "stroke-width": String((ACCESS_STROKE_WIDTHS[level] ?? 2) + (selected ? 1 : 0)),
                    ...(healthDash(health) === undefined
                      ? {}
                      : { "stroke-dasharray": healthDash(health) ?? "" }),
                  }),
                  svgEl(h, "path", {
                    d: `M${arrow.x - arrow.dir * 7} ${arrow.y - 4}L${arrow.x} ${arrow.y}L${arrow.x - arrow.dir * 7} ${arrow.y + 4}Z`,
                    fill: "currentColor",
                  }),
                ),
            ),
          );
      }),
      // A wide invisible stroke over each link picks it; its row in the details is the keyboard way.
      drawnLinks.map((edge) => {
        const geometry = layout.links.get(edge.id);
        if (geometry === undefined) return null;
        return svgEl(h, "path", {
          "aria-hidden": "true",
          [MAP_ITEM_ATTRIBUTE]: edge.id,
          d: geometry.d,
          stroke: "transparent",
          "stroke-width": "14",
          class: "cursor-pointer",
        })
          .key(`hit:${edge.id}`)
          .on("click", () =>
            options.onSelect(isSelected("edge", edge.id) ? null : { kind: "edge", id: edge.id }),
          )
          .children(svgEl(h, "title", {}).children(linkName(edge, backOf(edge), labelOf, m)));
      }),
    );

  const pills = routeEdges.map((edge) => {
    const geometry = layout.routes.get(edge.id);
    if (geometry === undefined) return null;
    const { pill } = geometry;
    return h.span
      .key(`pill:${edge.id}`)
      .attr("aria-hidden", "true")
      .attr(
        "style",
        `left:${pill.x}px;top:${pill.y}px;width:${pill.width}px;height:${pill.height}px`,
      )
      .class(
        "absolute flex items-center justify-center rounded-full border bg-background px-1.5 text-2xs leading-none text-muted-foreground",
        routeLit(edge) ? `${ROUTE_STYLES[edge.state].pill} z-1` : "",
        fade(!routeLit(edge)),
      )
      .children(
        h.span.class("truncate").children(edge.routeLabel ?? routeKindLabel(edge.routeKind, m)),
      );
  });

  const badges = drawnLinks.map((edge) => {
    const badge = layout.links.get(edge.id)?.badge;
    if (!badge) return null;
    const back = backOf(edge);
    const health = back === undefined ? edge.health : worseLinkHealth(edge.health, back.health);
    const selected = isSelected("edge", edge.id);
    if (badge.onDemand && !selected) return null;
    return h.button
      .key(`badge:${edge.id}`)
      .attr("type", "button")
      .attr(MAP_ITEM_ATTRIBUTE, edge.id)
      .attr("aria-pressed", selected ? "true" : "false")
      .attr("aria-label", linkName(edge, back, labelOf, m))
      .attr(
        "style",
        `top:${badge.y}px;height:${badge.height}px;max-width:${badge.width}px;${
          badge.side === 1 ? `left:${badge.x}px` : `right:${layout.width - badge.x - badge.width}px`
        }`,
      )
      .class(
        "absolute flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card px-1.5 text-2xs leading-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:border-primary aria-pressed:text-primary",
        lit === null || lit.edges.has(edge.id) ? healthTone(health) : "",
        badge.onDemand ? "z-10 shadow-sm/5" : "",
        fade(lit !== null && !lit.edges.has(edge.id)),
      )
      .on("click", () => options.onSelect(selected ? null : { kind: "edge", id: edge.id }))
      .children(
        back === undefined
          ? null
          : LucideIcon(h, ArrowUpDown, { size: 12 }).attr("class", "shrink-0"),
        AccessMeter(h, edge.link.access),
        h.span.class("truncate").children(accessLevelLabel(edge.link.access, m)),
      );
  });

  const stackCards = stacks.map((stack) => {
    const geometry = layout.stacks.get(stack.id);
    if (geometry === undefined) return null;
    const { face, tray, more } = geometry;
    const count = stack.memberIds.length;
    const range =
      stack.firstLabel === stack.lastLabel
        ? bidiTitle(stack.firstLabel)
        : `${bidiTitle(stack.firstLabel)} … ${bidiTitle(stack.lastLabel)}`;
    const group = stack.group === null ? null : foldGroupLabel(stack.group, m);
    const [only] = stack.sources;
    const partialBand = fleetStackPartial(stack) ? 20 : 0;
    const hidden = count - stack.shownIds.length;
    const selected = isSelected("stack", stack.id);
    const spoken =
      group !== null
        ? m(msg`${{ group }}: ${{ count }} environments with no links, ${{ range }}`)
        : m(
            msg`${{ range }}, ${{ count }} machines linked from ${{ sources: stack.sources.map((source) => labelOf(source.sourceId)).join(", ") }}. ${{ summary: stack.sources.length === 1 && only !== undefined ? m(msg`${{ access: accessLevelLabel(only.access, m) }}. ${{ reachable: stack.reachable }} of ${{ count }} reachable`) : m(msg`${{ reachable: stack.reachable }} of ${{ count }} reachable, from ${{ sources: stack.sources.length }} environments`) }}`,
          );
    return h.div
      .key(`stack:${stack.id}`)
      .class(fade(lit !== null && !lit.nodes.has(stack.id) && !selected))
      .children(
        ...[8, 4].map((lift) =>
          h.div
            .key(`lift:${lift}`)
            .attr("aria-hidden", "true")
            .attr(
              "style",
              `left:${face.x + lift}px;top:${face.y - lift}px;width:${face.width}px;height:${face.height}px`,
            )
            .class(
              "absolute rounded-lg border border-border bg-card transition-opacity duration-200 ease-out motion-reduce:transition-none",
              group !== null ? "border-dashed" : "",
              stack.expanded ? "opacity-0" : "",
            ),
        ),
        tray === null
          ? null
          : h.div
              .attr("aria-hidden", "true")
              .attr(
                "style",
                `left:${tray.x}px;top:${tray.y}px;width:${tray.width}px;height:${tray.height}px`,
              )
              .class("absolute rounded-xl border border-border/70 bg-foreground/3", APPEAR),
        dropTarget(
          h.button
            .attr("type", "button")
            .attr(MAP_ITEM_ATTRIBUTE, stack.id)
            .attr("aria-label", spoken)
            .attr("aria-pressed", selected ? "true" : "false")
            .attr(
              "style",
              `left:${face.x}px;top:${face.y}px;width:${face.width}px;height:${face.height}px`,
            )
            .class(
              NODE,
              "flex-col items-stretch overflow-clip rounded-lg border bg-card hover:border-foreground/50",
              partialBand > 0 ? "border-warning/60" : "border-foreground/25",
              group !== null ? "border-dashed" : "",
              selected ? "ring-2 ring-primary ring-inset" : "",
            )
            .on("click", () => options.onSelect(selected ? null : { kind: "stack", id: stack.id })),
          stack.id,
        ).children(
          h.span.class("flex min-h-0 min-w-0 flex-1 flex-col justify-center px-2.5 pr-8").children(
            h.span.class("flex items-center gap-1.5").children(
              h.span
                .attr("dir", "auto")
                .class("truncate text-xs leading-4 font-semibold text-foreground")
                .children(group ?? range),
              group === null
                ? null
                : h.span
                    .class(
                      "shrink-0 rounded-full bg-muted px-1.5 text-2xs leading-4 text-muted-foreground tabular-nums",
                    )
                    .children(String(count)),
            ),
            group !== null
              ? h.span
                  .class("block truncate text-2xs leading-4 text-muted-foreground")
                  .children(range)
              : h.span
                  .class("flex items-center gap-1.5 text-2xs leading-4 text-muted-foreground")
                  .children(
                    only !== undefined && stack.sources.length === 1
                      ? AccessMeter(h, only.access)
                      : null,
                    h.span
                      .class("whitespace-nowrap tabular-nums")
                      .children(
                        m(
                          msg`${plural({ machines: count }, { one: gtPart`${n} machine`, other: gtPart`${n} machines` })}`,
                        ),
                      ),
                  ),
          ),
          partialBand === 0
            ? null
            : h.span
                .attr("style", `height:${partialBand}px`)
                .class(
                  "flex shrink-0 items-center gap-1.5 border-t border-warning/30 bg-warning/16 px-2.5 text-2xs leading-none font-semibold text-warning-foreground",
                )
                .children(
                  LucideIcon(h, TriangleAlert, { size: 12 }).attr("class", "shrink-0 text-warning"),
                  h.span.class("shrink-0 whitespace-nowrap tabular-nums").children(
                    m(
                      msg({
                        context:
                          "on a card for a group of linked machines: how many of them answer right now",
                      })`${plural({ reachable: stack.reachable }, { "=0": "None reachable", other: gtPart`${n} reachable` })}`,
                    ),
                  ),
                  h.span
                    .class("h-1 min-w-0 flex-1 overflow-clip rounded-full bg-warning/25")
                    .children(
                      h.span
                        .class("block h-full rounded-full bg-warning")
                        .attr("style", `width:${(stack.reachable / count) * 100}%`),
                    ),
                ),
        ),
        h.button
          .attr("type", "button")
          .attr(MAP_ITEM_ATTRIBUTE, `${stack.id}:toggle`)
          .attr(
            "aria-label",
            stack.expanded
              ? m(msg("Collapse these machines"))
              : hidden > 0
                ? m(msg`Show the first ${{ shown: stack.shownIds.length }} machines on the map`)
                : m(msg("Show each machine on the map")),
          )
          .attr("aria-expanded", stack.expanded ? "true" : "false")
          .attr(
            "style",
            `left:${face.x + face.width - 28}px;top:${face.y + (face.height - partialBand) / 2 - 11}px`,
          )
          .class(
            "absolute flex size-5.5 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          )
          .on("click", () => options.onToggleStack(stack.id))
          .children(LucideIcon(h, stack.expanded ? FoldVertical : UnfoldVertical, { size: 14 })),
        more === null
          ? null
          : h.button
              .attr("type", "button")
              .attr(MAP_ITEM_ATTRIBUTE, fleetMoreNodeId(stack.id))
              .attr(
                "style",
                `left:${more.x}px;top:${more.y}px;width:${more.width}px;height:${more.height}px`,
              )
              .class(
                "absolute flex cursor-pointer items-center rounded-md border border-dashed border-foreground/30 px-2 text-2xs leading-none text-muted-foreground outline-none hover:border-foreground/55 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                APPEAR,
              )
              .on("click", () => options.onSelect({ kind: "stack", id: stack.id }))
              .children(
                h.span.class("truncate").children(
                  m(
                    msg({
                      context: "a card standing for the machines of a group that are not drawn",
                    })`and ${{ count: hidden }} more`,
                  ),
                ),
              ),
      );
  });

  const nodes = graph.nodes.map((node) => {
    const rect = layout.nodes.get(node.id);
    if (rect === undefined) return null;
    const style = `left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px`;
    const selected = isSelected("node", node.id);
    // apps/web's roving focus: one machine is the tab stop; arrow keys move between machines
    // and Space ticks one for a batch link.
    const tickable = node.kind !== "client";
    const base = (label: string) =>
      h.button
        .ref(MapNodeRef.at(node.id))
        .attr("type", "button")
        .attr(MAP_ITEM_ATTRIBUTE, node.id)
        .attr(
          "aria-label",
          options.ticked.has(node.id)
            ? m(msg({ context: "a machine ticked on a map" })`${{ label }}, selected`)
            : label,
        )
        .attr("aria-pressed", selected ? "true" : "false")
        .attr("tabindex", node.id === tabStop ? "0" : "-1")
        .attr("style", style)
        .on("click", nodeClick(node.id))
        .on("focus", () => options.onRove(node.id))
        .on(
          "keydown",
          ({ key, repeat, ctrl, meta, alt }) => {
            if (ctrl || meta || alt) return undefined;
            if (key === " ") return tickable && !repeat ? options.onTick([node.id]) : undefined;
            const direction = ARROW_ROVE[key];
            return direction === undefined ? undefined : options.onArrow(node.id, direction);
          },
          { preventDefault: true },
        )
        // The keydown ticked the machine; without this the button would also click.
        .on("keyup", ({ key }) => (key === " " && tickable ? options.onRove(node.id) : undefined), {
          preventDefault: true,
        });
    if (node.kind === "client") {
      return base(node.label)
        .key(node.id)
        .class(
          NODE,
          "gap-2 rounded-full border border-foreground/25 bg-card px-3.5 text-foreground hover:border-foreground/50",
          selected ? "ring-2 ring-primary ring-inset" : "",
          fade(dimNode(node.id)),
        )
        .children(
          LucideIcon(h, isElectron ? AppWindow : Globe, { size: 16 }).attr(
            "class",
            "shrink-0 text-muted-foreground",
          ),
          h.span.class("truncate text-xs font-semibold").children(clientLabel(m)),
        );
    }
    const incoming = links.filter((edge) => edge.to === node.id);
    if (node.kind === "target") {
      const focused = incoming.filter((edge) => lit?.edges.has(edge.id) === true);
      const shown =
        incoming.length === 1 ? incoming[0] : focused.length === 1 ? focused[0] : undefined;
      const first =
        shown ??
        incoming.toSorted((a, b) => linkTroubleRank(a.health) - linkTroubleRank(b.health))[0];
      const compact = rect.height < 32;
      return dropTarget(
        base(
          [
            node.label,
            m(msg("known only through a link")),
            ...incoming.map((edge) =>
              m(msg`from ${{ source: labelOf(edge.from) }}: ${{ summary: linkSummary(edge, m) }}`),
            ),
          ].join(", "),
        ),
        node.id,
      )
        .key(node.id)
        .class(
          NODE,
          "gap-2 border bg-card text-foreground/90 hover:border-foreground/50 hover:text-foreground",
          compact ? `rounded-md px-2 ${APPEAR}` : "rounded-lg px-2.5",
          first ? healthBorder(first.health) : "border-border",
          selected ? "ring-2 ring-primary ring-inset" : "",
          fade(dimNode(node.id)),
        )
        .children(
          h.span
            .class("flex w-3 shrink-0 justify-center")
            .children(first ? HealthGlyph(h, first.health) : null),
          h.span.class("min-w-0 flex-1").children(
            h.span
              .class(
                "block truncate",
                compact ? "text-2xs leading-none" : "text-xs leading-4 font-medium",
              )
              .attr("dir", textDirection(node.label))
              .children(node.label),
            compact || !first
              ? null
              : h.span
                  .class(
                    "block truncate text-2xs leading-4",
                    first.health.kind === "reachable" && first.health.expiresInDays === null
                      ? "text-muted-foreground"
                      : healthTone(first.health),
                  )
                  .children(
                    shown === undefined
                      ? m(
                          msg({
                            context:
                              "how many machines hold a link to this machine; pairs with '# links out'",
                          })`${plural({ count: incoming.length }, { one: gtPart`${n} link in`, other: gtPart`${n} links in` })}`,
                        )
                      : first.health.kind === "reachable" && first.health.expiresInDays === null
                        ? accessLevelLabel(first.link.access, m)
                        : `${accessLevelLabel(first.link.access, m)} · ${healthLabel(first.health, m)}`,
                  ),
          ),
          compact || !shown ? null : AccessMeter(h, shown.link.access),
        );
    }
    if (node.kind === "connect") {
      const status = `${m(msg("Not added"))} · ${connectAvailabilityText(node.availability, m)}`;
      return dropTarget(
        base(
          m(
            msg`${{ label: node.label }}, on your T3 Connect account, not added to this app. ${{ status: connectAvailabilityText(node.availability, m) }}`,
          ),
        ),
        node.id,
      )
        .key(node.id)
        .class(
          NODE,
          rect.height < 32
            ? `gap-1.5 rounded-md border border-dashed border-foreground/25 bg-card px-2 ${APPEAR}`
            : "gap-2 rounded-lg border border-dashed border-foreground/30 bg-card/60 px-2.5 hover:border-foreground/55",
          selected ? "ring-2 ring-primary ring-inset" : "",
          fade(dimNode(node.id)),
        )
        .children(
          LucideIcon(h, Cloud, { size: 16 }).attr("class", "shrink-0 text-muted-foreground"),
          h.span
            .class("min-w-0 flex-1")
            .children(
              h.span
                .class("block truncate text-xs leading-4 font-semibold text-foreground")
                .attr("dir", textDirection(node.label))
                .children(node.label),
              rect.height < 32
                ? null
                : h.span
                    .class("block truncate text-2xs leading-4 text-muted-foreground")
                    .children(status),
            ),
        );
    }
    const entry = entryOf(options, node);
    const routes = routeEdges.filter((edge) => edge.to === node.id);
    const refused = routes.length > 0 && routes.every((edge) => edge.state === "refused");
    const status = environmentStatusText(
      node,
      refused,
      entry?.awaitingApproval === true,
      links.filter((edge) => edge.from === node.id).length,
      m,
    );
    const dimmed = !node.enabled || node.phase === "unsupported";
    const handle = layout.handles.get(node.id);
    const over = options.drag?.overId === node.id;
    if (rect.height < 32) {
      return dropTarget(
        base(
          `${node.label}, ${connectionStateText(node, refused, entry?.awaitingApproval === true, m)}`,
        ),
        node.id,
      )
        .key(node.id)
        .class(
          NODE,
          "gap-1.5 rounded-md border border-dashed border-foreground/25 bg-card px-2 text-foreground/90 hover:border-foreground/50 hover:text-foreground",
          APPEAR,
          fade(dimNode(node.id)),
        )
        .children(
          h.span
            .attr("aria-hidden", "true")
            .class(
              "size-2 shrink-0 rounded-full",
              node.enabled ? phaseDot(node.phase) : "bg-muted-foreground/40",
            ),
          h.span
            .class("truncate text-2xs leading-none")
            .attr("dir", textDirection(node.label))
            .children(node.label),
        );
    }
    const spoken =
      node.phase === "connected"
        ? status
        : m(msg`${{ status: entry ? savedStatus(entry, m).text : status }}. Links unknown`);
    return h.div.key(node.id).children(
      dropTarget(
        base(
          [
            node.label,
            spoken,
            ...routes.map(
              (edge) =>
                `${edge.routeLabel ?? routeKindLabel(edge.routeKind, m)}: ${routeStateLabel(edge.state, m)}`,
            ),
          ].join(", "),
        ),
        node.id,
      )
        .class(
          NODE,
          "gap-2 rounded-lg border bg-card px-2.5 text-card-foreground shadow-sm/5 hover:border-foreground/45",
          dimmed ? "border-dashed border-foreground/25" : "border-foreground/20",
          over ? "border-primary" : "",
          selected ? "ring-2 ring-primary ring-inset" : "",
          fade(dimNode(node.id)),
        )
        .children(
          h.span
            .class(
              "relative flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/80",
              dimmed ? "opacity-60" : "",
            )
            .children(
              MachineIcon(h, node.machine ?? "server", 14),
              h.span
                .attr("aria-hidden", "true")
                .class(
                  "absolute -right-1 -bottom-1 size-2.5 rounded-full border-2 border-card",
                  node.enabled ? phaseDot(node.phase) : "bg-muted-foreground/40",
                ),
            ),
          h.span
            .class("min-w-0 flex-1 pr-1.5", dimmed ? "opacity-70" : "")
            .children(
              h.span
                .class("line-clamp-2 text-xs leading-4 font-semibold [overflow-wrap:anywhere]")
                .attr("dir", textDirection(node.label))
                .children(node.label),
              h.span
                .class(
                  "block truncate text-2xs leading-4",
                  node.outgoing === "error" && node.phase === "connected"
                    ? "text-destructive"
                    : "text-muted-foreground",
                )
                .children(status),
            ),
        ),
      handle !== undefined && node.linking === "ready"
        ? h.button
            .attr("type", "button")
            .attr(MAP_ITEM_ATTRIBUTE, `${node.id}:link`)
            .attr("aria-label", m(msg`Link ${{ label: node.label }} to another machine`))
            .attr("style", `left:${handle.x - 9}px;top:${handle.y - 9}px`)
            .class(
              "absolute flex size-4.5 cursor-crosshair items-center justify-center rounded-full bg-primary text-primary-foreground outline-none hover:scale-110 focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-inset motion-safe:transition-transform motion-safe:duration-150",
              fade(dimNode(node.id)),
            )
            // Drag onto a machine to link to it, or press to pick one in the link dialog.
            .draggable({ [LINK_DRAG_TYPE]: node.id }, { effectAllowed: "link" })
            .on("dragstart", () => options.onDragStart(node.id))
            .on("dragend", () => options.onDragEnd)
            .on("click", () => options.onLink(node.id, null))
            .children(LucideIcon(h, Plus, { size: 12 }))
        : null,
    );
  });

  const ticks = [...options.ticked].map((id) => {
    const rect = layout.nodes.get(id);
    if (rect === undefined) return null;
    return h.span
      .key(`tick:${id}`)
      .attr("aria-hidden", "true")
      .attr(
        "style",
        `left:${rect.x - 3}px;top:${rect.y - 3}px;width:${rect.width + 6}px;height:${rect.height + 6}px`,
      )
      .class("pointer-events-none absolute rounded-xl border-2 border-primary bg-primary/6")
      .children(
        h.span
          .class(
            "absolute -top-2 -left-2 flex size-4 items-center justify-center rounded-full bg-primary text-primary-foreground",
          )
          .children(LucideIcon(h, Check, { size: 10 })),
      );
  });

  const canvas = h.div
    .attr("data-slot", "environments-map")
    .attr("tabindex", "0")
    .attr("aria-label", m(msg("Map of your machines")))
    .class(
      "relative min-h-45 cursor-grab touch-none select-none overflow-clip bg-background/50 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-dragging:cursor-grabbing",
    )
    .attr(
      "style",
      `height:${canvasHeight}px;background-image:radial-gradient(circle, var(--border) 1px, transparent 1.5px);background-size:${grid}px ${grid}px;background-position:calc(50% + ${options.panX}px) ${translateY + options.panY}px`,
    )
    .on("keydown", ({ key, ctrl, meta, alt }) => {
      if (ctrl || meta || alt) return undefined;
      if (key === "+" || key === "=") return options.onZoomIn;
      if (key === "-") return options.onZoomOut;
      if (key === "0") return options.onFit;
      if (key === "Escape" && (options.selection !== null || options.ticked.size > 0)) {
        return options.onDeselect;
      }
      return undefined;
    })
    .on("dragleave", () => options.onDragOver(null))
    .onMount(
      TrackMapGestures({ panX: options.panX, panY: options.panY }).pipe(
        Mount.map(options.onGesture),
      ),
    )
    .children(
      h.div
        .attr(MAP_PAN_ATTRIBUTE, "")
        .class("absolute inset-0")
        .attr("style", `translate:${options.panX}px ${options.panY}px`)
        .children(
          h.div
            .class("absolute left-1/2 origin-top")
            .attr(
              "style",
              `top:${translateY}px;width:${layout.width}px;height:${layout.height}px;transform:translateX(-50%) scale(${scale})`,
            )
            .children(
              h.div
                .attr("role", "group")
                .attr("aria-label", m(msg("Map of your machines")))
                .children(
                  ...columns,
                  lines,
                  ...pills,
                  ...badges,
                  ...stackCards,
                  ...nodes,
                  ...ticks,
                ),
            ),
        ),
    );

  return [
    toolbar,
    options.dropped === null ? null : CodeOnlyNotice(h, options, options.dropped),
    canvas,
    Legend(h, options, pairs.size > 0),
    h.div
      .attr("role", "group")
      .attr("aria-label", m(msg("Details")))
      .class("min-h-20 border-t border-border/60 text-xs outline-none")
      .children(
        options.connectProblem === null
          ? null
          : h.div
              .class(
                "flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border/60 px-3 py-2 sm:px-4",
              )
              .children(
                h.p
                  .class("min-w-0 flex-1 text-muted-foreground")
                  .children(
                    h.span
                      .class("font-medium text-destructive")
                      .children(m(msg("Could not load T3 Connect environments"))),
                    " ",
                    options.connectProblem.message,
                  ),
                Button(h, {
                  size: "xs",
                  variant: "outline",
                  onPress: options.connectProblem.onRetry,
                }).children(m(msg("Try again"))),
              ),
        Details(h, options, { links, pairs, labelOf, summary, attention }),
      ),
  ];
};

const HelpPopover = <M, RS, RC>(h: Html.H<M>, options: FleetMapOptions<M, RS, RC>) => {
  const { m } = options;
  const canLink = options.graph.nodes.some(
    (node) => node.kind === "environment" && node.linking === "ready",
  );
  return Popover.Root(h, {
    key: "map-help",
    props: { open: options.helpOpen, side: "bottom", align: "end" },
    onEmit: Popover.events(h, {
      onOpen: () => options.onHelp(true),
      onClose: () => options.onHelp(false),
    }),
    view: (popover) =>
      h.span.class("inline-flex").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          element: popover.trigger({ element: h.button }),
        })
          .attr("aria-label", m(msg("How to use the map")))
          .children(LucideIcon(h, CircleQuestionMark, { size: 14 })),
        Popover.Content(h, popover, {
          popupClass: "w-64 px-3 py-3",
          padding: "none",
          children: [
            h.ul
              .class("list-disc space-y-1 pl-4 text-xs text-muted-foreground")
              .children(
                h.li.children(m(msg("Select a machine to manage it."))),
                canLink ? h.li.children(m(msg("Drag a plus onto a machine to link them."))) : null,
                canLink
                  ? h.li.children(m(msg("Shift-click or Shift-drag to select several")))
                  : null,
                h.li.children(m(msg("A link reaches one machine and stops there."))),
              ),
          ],
        }),
      ),
  });
};

/** apps/web's CodeOnlyNotice: why a drop cannot be linked in one go, and one-at-a-time instead. */
const CodeOnlyNotice = <M, RS, RC>(
  h: Html.H<M>,
  options: FleetMapOptions<M, RS, RC>,
  dropped: CodeOnlyDrop,
) => {
  const { m } = options;
  const byId = new Map(options.graph.nodes.map((node) => [node.id, node]));
  const machines = dropped.machineIds.flatMap((id) => {
    const node = byId.get(id);
    return node === undefined ? [] : [node];
  });
  if (!byId.has(dropped.sourceId) || machines.length === 0) return null;
  return h.div
    .attr("role", "status")
    .class(
      "flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border/60 bg-background/50 px-3 py-2 text-xs",
    )
    .children(
      h.p
        .class("min-w-0 flex-1 basis-64 text-muted-foreground")
        .children(needsCodeText(machines.length, m)),
      Menu.Root(h, {
        key: "code-only-menu",
        props: {
          open: options.droppedMenuOpen,
          items: machines.map((machine) => ({ value: machine.id, label: machine.label })),
          side: "bottom",
          align: "end",
        },
        onEmit: Menu.events(h, {
          onOpen: () => options.onDroppedMenu(true),
          onClose: () => options.onDroppedMenu(false),
          onPick: (value) => options.onLinkOne(dropped.sourceId, value),
        }),
        view: (menu) =>
          h.div.class("contents").children(
            Button(h, {
              size: "xs",
              variant: "outline",
              element: menu.trigger({ element: h.button }),
            }).children(m(msg("Link one with a code…"))),
            Menu.Popup(h, menu).children(
              machines.map((machine) =>
                Menu.Item(h, menu, { value: machine.id })
                  .key(machine.id)
                  .children(
                    h.span.attr("dir", textDirection(machine.label)).children(machine.label),
                  ),
              ),
            ),
          ),
      }),
      Button(h, { size: "icon-xs", variant: "ghost", onPress: options.onDismissDropped })
        .attr("aria-label", m(msg("Dismiss")))
        .children(LucideIcon(h, X, { size: 12 })),
    );
};

const ROUTE_LEGEND: ReadonlyArray<FleetRouteState> = ["in-use", "standby", "down"];

const Legend = <M, RS, RC>(h: Html.H<M>, options: FleetMapOptions<M, RS, RC>, twoWay: boolean) => {
  const { m } = options;
  const sample = (state: FleetRouteState) =>
    h
      .el("svg")
      .attrs({ "aria-hidden": "true", width: "20", height: "6", class: "shrink-0" })
      .children(
        svgEl(h, "path", {
          d: "M1 3H19",
          stroke: "currentColor",
          "stroke-width": String(ROUTE_STYLES[state].width),
          ...(ROUTE_STYLES[state].dash === undefined
            ? {}
            : { "stroke-dasharray": ROUTE_STYLES[state].dash ?? "" }),
          class: ROUTE_STYLES[state].wire,
        }),
      );
  return h.div.class("flex items-center justify-between gap-3 bg-background/50 px-3 py-1").children(
    h.ul
      .attr("aria-label", m(msg("How to read the lines")))
      .class(
        "flex min-w-0 items-center gap-x-3 overflow-clip whitespace-nowrap text-2xs text-muted-foreground",
      )
      .children(
        ...ROUTE_LEGEND.map((state) =>
          h.li
            .key(state)
            .class("flex items-center gap-1.5")
            .children(
              sample(state),
              state === "down" ? m(msg("Offline")) : routeStateLabel(state, m),
            ),
        ),
        h.li.class("flex items-center gap-1.5").children(
          h
            .el("svg")
            .attrs({
              "aria-hidden": "true",
              viewBox: "0 0 22 6",
              class: "h-1.5 w-5.5 text-foreground/70",
            })
            .children(svgEl(h, "path", { d: "M0 3L22 0.5V5.5Z", fill: "currentColor" })),
          m(msg({ context: "noun, in a map legend: a line joining two linked machines" })`Link`),
        ),
        twoWay
          ? h.li.class("flex items-center gap-1.5").children(
              h
                .el("svg")
                .attrs({
                  "aria-hidden": "true",
                  viewBox: "0 0 22 8",
                  class: "h-2 w-5.5 text-foreground/70",
                })
                .children(
                  svgEl(h, "path", {
                    d: "M5 4H17",
                    stroke: "currentColor",
                    "stroke-width": "1.75",
                  }),
                  svgEl(h, "path", { d: "M0 4L6 0.5V7.5ZM22 4L16 0.5V7.5Z", fill: "currentColor" }),
                ),
              m(msg({ context: "in a map legend: a link that goes both ways" })`Two-way`),
            )
          : null,
      ),
    h.div
      .class(
        "flex shrink-0 items-center gap-1 rounded-lg border border-border/60 bg-popover/90 p-0.5 shadow-xs/5",
      )
      .children(
        Button(h, { variant: "ghost-muted", size: "icon-xs", onPress: options.onZoomOut })
          .attr("aria-label", m(msg("Zoom out")))
          .children(LucideIcon(h, Minus, { size: 14 })),
        Button(h, { variant: "ghost-muted", size: "icon-xs", onPress: options.onZoomIn })
          .attr("aria-label", m(msg("Zoom in")))
          .children(LucideIcon(h, Plus, { size: 14 })),
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          disabled: options.zoom === 1 && options.panX === 0 && options.panY === 0,
          onPress: options.onFit,
        })
          .attr("aria-label", m(msg("Fit the map to view")))
          .children(LucideIcon(h, Maximize, { size: 14 })),
      ),
  );
};

const Heading = <M>(h: Html.H<M>, title: string, detail: string | null) =>
  h.div
    .class("mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5")
    .children(
      h.h3.class("text-sm font-medium text-foreground").children(title),
      detail === null || detail === ""
        ? null
        : h.span.class("text-muted-foreground").children(detail),
    );

const iso = (value: DateTime.Utc) => formatAccessTimestamp(DateTime.formatIso(value));

/** One link as a row: what it reaches, its access, where, and how it is doing. */
const LinkButton = <M, RS, RC>(
  h: Html.H<M>,
  options: FleetMapOptions<M, RS, RC>,
  edge: FleetLinkEdge,
  label: string,
) => {
  const { m } = options;
  const attention = linkNeedsAttention(edge.health);
  return h.li.key(edge.id).children(
    h.button
      .attr("type", "button")
      .class(
        "grid w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-1.5 py-1 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset lg:grid-cols-[auto_minmax(0,10rem)_minmax(0,10rem)_minmax(0,1fr)_auto]",
      )
      .on("click", () => options.onSelect({ kind: "edge", id: edge.id }))
      .children(
        AccessMeter(h, edge.link.access, "text-foreground/80"),
        h.span
          .class("truncate font-medium text-foreground")
          .attr("dir", textDirection(label))
          .children(label),
        h.span.class("truncate text-foreground/80").children(accessLevelLabel(edge.link.access, m)),
        h.span
          .class("hidden truncate font-mono text-2xs text-muted-foreground lg:block")
          .children(edge.link.urls[0] ?? ""),
        h.span
          .class(
            "flex shrink-0 items-center gap-1.5",
            attention ? healthTone(edge.health) : "text-muted-foreground",
          )
          .children(
            HealthGlyph(h, edge.health),
            attention
              ? healthLabel(edge.health, m)
              : m(
                  msg({
                    context: "the date a link between two machines stops working",
                  })`Expires ${{ date: iso(edge.link.expiresAt) }}`,
                ),
          ),
      ),
  );
};

const LinkList = <M, RS, RC>(
  h: Html.H<M>,
  options: FleetMapOptions<M, RS, RC>,
  title: string | null,
  action: View.Content<M> | null,
  edges: ReadonlyArray<FleetLinkEdge>,
  labelOf: (edge: FleetLinkEdge) => string,
) =>
  h.section.children(
    h.div
      .class("mb-1 flex min-h-6 items-center gap-3")
      .children(
        title === null ? null : h.h4.class("font-medium text-foreground").children(title),
        action,
      ),
    edges.length > 0
      ? h.ul
          .class("-mx-1.5 max-h-48 overflow-y-auto")
          .children(edges.map((edge) => LinkButton(h, options, edge, labelOf(edge))))
      : null,
  );

/** apps/web's LinkDetails: one link in full, with "Link back…" and "Forget". */
const LinkDetails = <M, RS, RC>(
  h: Html.H<M>,
  options: FleetMapOptions<M, RS, RC>,
  edge: FleetLinkEdge,
  labelOf: (id: string) => string,
) => {
  const { m } = options;
  const { link, health } = edge;
  const level = AGENTS_ACCESS_LEVELS.find((entry) => entry.access === link.access);
  const term = "text-muted-foreground";
  const endpoint =
    "cursor-pointer rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
  const busy = options.forgetting === edge.id;
  return h.div.key(edge.id).children(
    h.div.class("mb-2 flex flex-wrap items-center justify-between gap-2").children(
      h.h3.class("flex min-w-0 flex-wrap items-center gap-1.5 text-sm").children(
        h.button
          .attr("type", "button")
          .class(endpoint)
          .on("click", () => options.onSelect({ kind: "node", id: edge.from }))
          .children(labelOf(edge.from)),
        LucideIcon(h, ArrowRight, { size: 14 })
          .attr("role", "img")
          .attr("aria-hidden", undefined)
          .attr(
            "aria-label",
            m(msg({ context: "between two machine names: A links to B" })`links to`),
          )
          .attr("class", "text-muted-foreground"),
        h.button
          .attr("type", "button")
          .class(endpoint)
          .on("click", () => options.onSelect({ kind: "node", id: edge.to }))
          .children(labelOf(edge.to)),
      ),
      h.div.class("flex items-center gap-2").children(
        fleetLinkBackOffered(options.graph, edge)
          ? Button(h, {
              size: "xs",
              variant: "outline",
              onPress: options.onLinkBack(edge),
            }).children(
              m(
                msg({
                  context: "button: also link the second machine to the first one",
                })`Link back…`,
              ),
            )
          : null,
        Button(h, {
          size: "xs",
          variant: "destructive-outline",
          disabled: busy,
          onPress: options.onForget(edge),
        }).children(busy ? m(msg("Forgetting…")) : m(msg("Forget"))),
      ),
    ),
    h.dl
      .class("grid max-w-2xl grid-cols-[auto_1fr] gap-x-4 gap-y-1.5")
      .children(
        h.dt.class(term).children(m(msg({ context: "access level" })`Access`)),
        h.dd.children(
          h.span
            .class("flex items-center gap-2 font-medium text-foreground")
            .children(
              AccessMeter(h, link.access, "text-foreground/80"),
              accessLevelLabel(link.access, m),
            ),
          h.span
            .class("text-muted-foreground")
            .children(level === undefined ? "" : m(level.description)),
        ),
        h.dt
          .class(term)
          .children(m(msg({ context: "state of a link between two machines" })`Status`)),
        h.dd
          .class(
            "flex items-center gap-1.5",
            linkNeedsAttention(health) ? healthTone(health) : "text-foreground",
          )
          .children(HealthGlyph(h, health), peerLinkStatusText(health, m)),
        h.dt
          .class(term)
          .children(m(msg({ context: "label before the date a link expires" })`Expires`)),
        h.dd.class("text-foreground").children(iso(link.expiresAt)),
        h.dt.class(term).children(m(msg("Addresses"))),
        h.dd
          .class("min-w-0 font-mono text-2xs break-all text-foreground")
          .children(link.urls.map((url) => h.span.key(url).class("block").children(url))),
        h.dt
          .class(term)
          .children(m(msg({ context: "label before the date a link was made" })`Linked`)),
        h.dd.class("text-foreground").children(iso(link.linkedAt)),
        link.lastReachedAt ? h.dt.class(term).children(m(msg("Last reached"))) : null,
        link.lastReachedAt ? h.dd.class("text-foreground").children(iso(link.lastReachedAt)) : null,
      ),
  );
};

function linksNote(node: FleetEnvironmentNode, m: Messages): string | null {
  if (node.phase !== "connected") return m(msg("Not connected, so its links are not shown."));
  switch (node.outgoing) {
    case "off":
      return m(
        msg`To link from ${{ label: node.label }}, turn on Linked environments in its Labs settings.`,
      );
    case "unknown":
      return m(msg`This app may not read the links ${{ label: node.label }} holds.`);
    case "error":
      return m(
        msg`Could not load the links ${{ label: node.label }} holds: ${{ error: node.outgoingError ?? "" }}`,
      );
    case "loading":
      return m(msg("Loading linked environments…"));
    case "loaded":
      return null;
  }
}

const Details = <M, RS, RC>(
  h: Html.H<M>,
  options: FleetMapOptions<M, RS, RC>,
  context: {
    readonly links: ReadonlyArray<FleetLinkEdge>;
    readonly pairs: ReturnType<typeof fleetTwoWayLinks>;
    readonly labelOf: (id: string) => string;
    readonly summary: ReturnType<typeof fleetSummary>;
    readonly attention: number;
  },
): View.Content<M, RS | RC> => {
  const { m, graph, selection } = options;
  const { links, labelOf } = context;
  const edge =
    selection?.kind === "edge" ? links.find((entry) => entry.id === selection.id) : undefined;
  const stack =
    selection?.kind === "stack"
      ? options.stacks.find((entry) => entry.id === selection.id)
      : undefined;
  const node =
    selection?.kind === "node" ? graph.nodes.find((entry) => entry.id === selection.id) : undefined;
  const pair = edge === undefined ? undefined : context.pairs.get(edge.id);
  if (pair !== undefined) {
    return h.div
      .class(SECTION)
      .children(
        h.p.class("mb-3 text-muted-foreground").children(m(msg("Two links, one each way."))),
        h.div
          .class("space-y-4")
          .children(
            LinkDetails(h, options, pair.forward, labelOf),
            LinkDetails(h, options, pair.back, labelOf),
          ),
      );
  }
  if (edge !== undefined)
    return h.div.class(SECTION).children(LinkDetails(h, options, edge, labelOf));
  if (stack !== undefined) return StackDetails(h, options, stack, links, labelOf);
  if (node !== undefined) return NodeDetails(h, options, node, links, labelOf);
  const { machines, links: linkCount, loading } = context.summary;
  const title =
    linkCount !== null
      ? m(
          msg`${plural({ machines }, { one: gtPart`${n} machine`, other: gtPart`${n} machines` })}, ${plural({ links: linkCount }, { "=0": "no links", one: gtPart`${n} link`, other: gtPart`${n} links` })}`,
        )
      : m(
          msg`${plural({ machines }, { one: gtPart`${n} machine`, other: gtPart`${n} machines` })}`,
        );
  return h.div.class(SECTION).children(
    Heading(
      h,
      title,
      loading
        ? m(msg("Loading links…"))
        : context.attention > 0
          ? m(
              msg({
                context: "after a count of links: how many of those links have a problem",
              })`${plural({ count: context.attention }, { one: gtPart`${n} needs attention`, other: gtPart`${n} need attention` })}`,
            )
          : null,
    ),
  );
};

const StackDetails = <M, RS, RC>(
  h: Html.H<M>,
  options: FleetMapOptions<M, RS, RC>,
  stack: FleetStack,
  links: ReadonlyArray<FleetLinkEdge>,
  labelOf: (id: string) => string,
) => {
  const { m, graph } = options;
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const members = stack.memberIds.flatMap((id) => {
    const node = nodeById.get(id);
    if (node === undefined || node.kind === "client") return [];
    if (node.kind === "target") {
      const into = links.filter((edge) => edge.to === id);
      const worst = into.toSorted(
        (a, b) => linkTroubleRank(a.health) - linkTroubleRank(b.health),
      )[0];
      return [
        {
          id,
          label: node.label,
          detail:
            into.length === 1 && worst !== undefined
              ? accessLevelLabel(worst.link.access, m)
              : m(
                  msg`${plural({ count: into.length }, { one: gtPart`${n} link in`, other: gtPart`${n} links in` })}`,
                ),
          address: node.address,
          worst: worst ?? null,
        },
      ];
    }
    const entry = entryOf(options, node);
    return [
      {
        id,
        label: node.label,
        detail: entry === undefined ? m(msg("Not added")) : savedStatus(entry, m).text,
        address: null,
        worst: null,
      },
    ];
  });
  const filtering = options.stackQuery.trim() !== "";
  const shown = filtering
    ? members.filter((member) => fleetNameMatches(member.label, options.stackQuery))
    : members;
  const range =
    stack.firstLabel === stack.lastLabel
      ? bidiTitle(stack.firstLabel)
      : `${bidiTitle(stack.firstLabel)} … ${bidiTitle(stack.lastLabel)}`;
  const [only] = stack.sources;
  const detail =
    stack.kind === "environments"
      ? [
          m(
            msg`${plural({ count: members.length }, { one: gtPart`${n} environment`, other: gtPart`${n} environments` })}`,
          ),
          m(msg({ context: "these environments take part in no link" })`No links`),
        ]
      : [
          m(
            msg`${plural({ machines: members.length }, { one: gtPart`${n} machine`, other: gtPart`${n} machines` })}`,
          ),
          stack.sources.map((source) => labelOf(source.sourceId)).join(", "),
          ...(stack.sources.length === 1 && only !== undefined
            ? [accessLevelLabel(only.access, m)]
            : []),
          m(
            msg({
              context:
                "on a card for a group of linked machines: how many of them answer right now",
            })`${plural({ reachable: stack.reachable }, { "=0": "None reachable", other: gtPart`${n} reachable` })}`,
          ),
        ];
  return h.div.class(SECTION).children(
    h.div.class("flex flex-wrap items-start justify-between gap-2").children(
      Heading(h, range, detail.join(" · ")),
      Button(h, {
        size: "xs",
        variant: "outline",
        onPress: options.onToggleStack(stack.id),
      }).children(
        stack.expanded
          ? m(msg({ context: "button: folds a group of machines back into one card" })`Collapse`)
          : m(msg("Show on map")),
      ),
    ),
    members.length > 9
      ? h.div.class("mb-1.5 w-56").children(
          Input(h, {
            value: options.stackQuery,
            size: "compact",
            onUpdate: options.onStackQuery,
          })
            .attr("role", "searchbox")
            .attr("aria-label", m(msg("Filter these machines by name")))
            .attr("placeholder", m(msg("Filter by name"))),
        )
      : null,
    h.ul.class("-mx-1.5 max-h-64 overflow-y-auto").children(
      shown.map((member) =>
        h.li.key(member.id).children(
          h.button
            .attr("type", "button")
            .attr("style", "height:28px")
            .class(
              "grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset lg:grid-cols-[minmax(0,12rem)_minmax(0,10rem)_minmax(0,1fr)_auto]",
            )
            .on("click", () => options.onSelect({ kind: "node", id: member.id }))
            .children(
              h.span
                .class("truncate font-medium text-foreground")
                .attr("dir", textDirection(member.label))
                .children(member.label),
              h.span.class("truncate text-foreground/80").children(member.detail),
              h.span
                .class("hidden truncate font-mono text-2xs text-muted-foreground lg:block")
                .children(member.address ?? ""),
              member.worst === null
                ? h.span
                : h.span
                    .class(
                      "flex shrink-0 items-center gap-1.5",
                      linkNeedsAttention(member.worst.health)
                        ? healthTone(member.worst.health)
                        : "text-muted-foreground",
                    )
                    .children(
                      HealthGlyph(h, member.worst.health),
                      healthLabel(member.worst.health, m),
                    ),
            ),
        ),
      ),
    ),
  );
};

const NodeDetails = <M, RS, RC>(
  h: Html.H<M>,
  options: FleetMapOptions<M, RS, RC>,
  node: FleetNode,
  links: ReadonlyArray<FleetLinkEdge>,
  labelOf: (id: string) => string,
): View.Content<M, RS | RC> => {
  const { m, graph } = options;
  if (node.kind === "client") {
    const hosts = graph.nodes.filter((entry) => entry.kind === "environment");
    return h.div
      .class(SECTION)
      .children(
        Heading(
          h,
          node.label,
          m(
            msg`${{ connected: hosts.filter((entry) => entry.kind === "environment" && entry.phase === "connected").length }} of ${{ total: hosts.length }} connected`,
          ),
        ),
        h.p
          .class("text-muted-foreground")
          .children(m(msg("Each line from here is a saved route to an environment."))),
      );
  }
  const out = links.filter((edge) => edge.from === node.id);
  const incoming = links.filter((edge) => edge.to === node.id);
  const linkedFrom = LinkList(
    h,
    options,
    m(
      msg`${plural({ count: incoming.length }, { "=0": "No known machine links here", one: gtPart`Linked from ${n} machine`, other: gtPart`Linked from ${n} machines` })}`,
    ),
    null,
    incoming,
    (edge) => labelOf(edge.from),
  );
  if (node.kind === "connect") {
    return h.div
      .class("contents")
      .children(
        options.renderConnect(node.environmentId),
        h.div
          .class(SECTION, "space-y-3 border-t border-border/60")
          .children(
            h.p
              .class("max-w-2xl text-muted-foreground")
              .children(m(msg`Add ${{ label: node.label }} to this app to connect to it.`)),
            incoming.length > 0 ? linkedFrom : null,
          ),
      );
  }
  if (node.kind === "target") {
    return h.div.class(SECTION).children(
      h.div.class("flex flex-wrap items-start justify-between gap-2").children(
        Heading(h, bidiTitle(node.label), m(msg("Known only through a link"))),
        Button(h, {
          size: "xs",
          variant: "outline",
          onPress: options.onAddEnvironment({
            environmentId: node.environmentId,
            label: node.label,
            host: node.address,
          }),
        }).children(LucideIcon(h, Plus, { size: 12 }), m(msg("Add environment"))),
      ),
      h.div
        .class("space-y-4")
        .children(incoming.map((edge) => LinkDetails(h, options, edge, labelOf))),
    );
  }
  const entry = entryOf(options, node);
  const saved = options.renderSaved(node.environmentId);
  const note = linksNote(node, m);
  const reconnect =
    entry !== undefined &&
    entry.primary !== true &&
    saved !== null &&
    node.enabled &&
    node.phase !== "connected" &&
    node.phase !== "unsupported"
      ? h.div.class("flex flex-wrap items-center gap-2").children(
          h.span.class("text-muted-foreground").children(savedStatus(entry, m).text),
          Button(h, {
            size: "xs",
            variant: "outline",
            disabled: node.phase === "connecting",
            onPress:
              entry.signInMissing === true
                ? options.onReload
                : options.onReconnect(node.environmentId),
          }).children(entry.signInMissing === true ? m(msg("Reload")) : m(msg("Reconnect"))),
        )
      : null;
  return h.div.class("contents").children(
    saved ??
      h.div
        .class("grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 px-3 py-2.5 sm:px-4")
        .children(
          MachineIcon(h, node.machine ?? "server").attr("class", "size-4 text-muted-foreground"),
          h.div.class("min-w-0").children(
            h.p
              .class("truncate text-sm font-medium text-foreground")
              .attr("dir", textDirection(node.label))
              .children(node.label),
            h.p
              .class("truncate text-xs text-muted-foreground")
              // apps/web's EnvironmentRow subtitle: transport · status · version.
              .children(
                entry === undefined
                  ? ""
                  : [
                      transportText(entry, m),
                      savedStatus(entry, m).text,
                      shownHostVersion(entry, options.versionOf(node.environmentId), m),
                    ]
                      .filter((part) => part !== null && part !== "")
                      .join(" · "),
              ),
          ),
        ),
    h.div.class(SECTION, "space-y-3 border-t border-border/60").children(
      reconnect,
      note === null ? null : h.p.class("max-w-2xl text-muted-foreground").children(note),
      LinkList(
        h,
        options,
        node.outgoing === "loaded"
          ? m(
              msg`${plural({ count: out.length }, { "=0": "Links to no one", one: gtPart`Links to ${n} machine`, other: gtPart`Links to ${n} machines` })}`,
            )
          : null,
        node.linking === "ready"
          ? h.div.class("ms-auto flex items-center gap-2").children(
              graph.nodes.filter((entry) => entry.kind === "environment" && entry.id !== node.id)
                .length > 1
                ? Button(h, {
                    size: "xs",
                    variant: "outline",
                    onPress: options.onLinkSeveral(node.id),
                  }).children(m(msg("Link several…")))
                : null,
              Button(h, { size: "xs", onPress: options.onLink(node.id, null) }).children(
                LucideIcon(h, Plus, { size: 12 }),
                m(msg({ context: "verb, links an environment" })`Link`),
              ),
            )
          : null,
        out,
        (edge) => labelOf(edge.to),
      ),
      linkedFrom,
    ),
  );
};

export { FLEET_CLIENT_NODE_ID };
