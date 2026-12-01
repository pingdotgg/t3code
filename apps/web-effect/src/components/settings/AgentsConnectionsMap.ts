import type { Html } from "@effect/ui/html";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { AppWindow, CircleQuestionMark, Cloud, Globe, Maximize, Minus, Plus, Search } from "lucide";

import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { Mount, type View } from "@effect/ui";

import type { EnvironmentEntry } from "../../services/Environments.ts";
import { isElectron } from "../../lib/desktop.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";
import {
  MAP_ITEM_ATTRIBUTE,
  MAP_PAN_ATTRIBUTE,
  type MapGesture,
  TrackMapGestures,
} from "./connections/mapGestures.ts";
import { Button, LucideIcon, Popover } from "../../ui/index.ts";

/** What the map knows of each saved machine from its server config. */
export interface MapMachine {
  readonly machine: EnvironmentMachineKind;
  readonly version: string | null;
}

/** A machine on the signed-in T3 Connect account that this app has not added. */
export interface ConnectMapMachine {
  readonly environmentId: string;
  readonly label: string;
  readonly availability: "checking" | "online" | "offline" | "error";
}

/** apps/web's EnvironmentsMap connectAvailabilityText. */
function connectAvailabilityText(
  availability: ConnectMapMachine["availability"],
  m: MFunctionType,
): string {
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

/** The map's T3 Connect machines, the listing's problem, and the Add rows a node's details show. */
export interface ConnectMapOptions<M, R> {
  readonly machines: ReadonlyArray<ConnectMapMachine>;
  readonly problem: string | null;
  readonly onRetry: M;
  readonly renderMachine: (environmentId: string) => View.Content<M, R>;
}

/** How a route line is drawn, from apps/web's EnvironmentsMap ROUTE_STYLES. */
const ROUTE_STYLES = {
  "in-use": {
    wire: "text-success",
    width: 1.75,
    dash: undefined,
    pill: "border-success/70 font-medium text-foreground",
  },
  standby: { wire: "text-muted-foreground/60", width: 1, dash: undefined, pill: "border-border" },
  trying: { wire: "text-warning", width: 1, dash: "1 4", pill: "border-warning/60" },
  down: { wire: "text-muted-foreground/60", width: 1, dash: "4 4", pill: "border-dashed" },
} as const;
type RouteState = keyof typeof ROUTE_STYLES;

const routeState = (phase: string): RouteState =>
  phase === "connected"
    ? "in-use"
    : phase === "connecting" || phase === "backoff"
      ? "trying"
      : phase === "available"
        ? "standby"
        : "down";

/** apps/web's clientLabel: the desktop app is a device, a browser tab is a browser. */
const clientLabel = (m: MFunctionType) =>
  isElectron ? m(msg("This device")) : m(msg("This browser"));

/** apps/web's routeKindLabel, read from the saved address since the client keeps no route kind. */
function routeLabel(entry: EnvironmentEntry, m: MFunctionType): string {
  if (entry.primary) return m(msg("This device"));
  // An SSH or T3 Connect route has no saved address; its route names its kind.
  if (entry.address === null) {
    const route = entry.routes?.find((candidate) => candidate.inUse) ?? entry.routes?.[0];
    if (route !== undefined) return m(route.label);
  }
  const host = (entry.address ?? "").replace(/^[a-z]+:\/\//i, "").split(/[/:]/)[0] ?? "";
  if (host === "localhost" || host.startsWith("127.") || host === "[::1]") {
    return m(msg("This device"));
  }
  if (host.endsWith(".ts.net") || host.startsWith("100.")) return "Tailscale";
  if (/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host) || host.endsWith(".local")) {
    return "LAN";
  }
  return m(msg("Public", { $context: "kind of network route: a public internet address" }));
}

/** apps/web's connectionStateText for a machine that is not connected. */
export function phaseText(phase: string, m: MFunctionType): string {
  switch (phase) {
    case "connected":
      return m(msg("Connected"));
    case "connecting":
      return m(msg("Connecting…"));
    case "backoff":
      return m(msg("Reconnecting…"));
    case "offline":
      return m(msg("Offline"));
    case "blocked":
      return m(msg("Connection failed"));
    default:
      return m(msg("Not connected"));
  }
}

/** What the map says under the primary: its outgoing links, or that linking is off. */
export type PeerLinkSummary =
  | { readonly _tag: "loading" }
  | { readonly _tag: "off" }
  | { readonly _tag: "error" }
  | {
      readonly _tag: "loaded";
      readonly count: number;
      /** The environments this machine links to: the only incoming links this app can read. */
      readonly targets: ReadonlyArray<string>;
    };

function nodeSubtitle(entry: EnvironmentEntry, links: PeerLinkSummary, m: MFunctionType): string {
  if (entry.phase !== "connected") return phaseText(entry.phase, m);
  if (!entry.primary) return m(msg("Links not readable from here"));
  switch (links._tag) {
    case "loading":
      return m(msg("Loading links…"));
    case "off":
      return m(msg("Linked environments is off"));
    case "error":
      return m(msg("Links could not be loaded"));
    case "loaded":
      return m(
        msg("{count, plural, =0 {No links out} one {# link out} other {# links out}}", {
          count: links.count,
        }),
      );
  }
}

const machineOf = (
  entry: EnvironmentEntry,
  options: {
    readonly primaryMachine: EnvironmentMachineKind;
    readonly machines: Readonly<Record<string, MapMachine>>;
  },
): EnvironmentMachineKind =>
  entry.primary
    ? options.primaryMachine
    : (options.machines[entry.environmentId]?.machine ?? "server");

const svg = <M>(h: Html.H<M>) => h.el("svg").attr("aria-hidden", "true");
const svgPath = <M>(h: Html.H<M>, attrs: Readonly<Record<string, string>>) =>
  h.el("path").attrs(attrs);

const LegendSample = <M>(h: Html.H<M>, state: RouteState) =>
  svg(h)
    .attrs({ viewBox: "0 0 18 4", class: `h-1 w-4.5 ${ROUTE_STYLES[state].wire}` })
    .children(
      svgPath(h, {
        d: "M0 2H18",
        stroke: "currentColor",
        "stroke-width": String(ROUTE_STYLES[state].width + 0.25),
        ...(ROUTE_STYLES[state].dash ? { "stroke-dasharray": ROUTE_STYLES[state].dash } : {}),
      }),
    );

// The map's unscaled layout, from apps/web's EnvironmentsMap: the app column, then machines.
const CLIENT = { left: 0, width: 148, height: 44 };
const MACHINE = { left: 374, width: 180, height: 68, gap: 12, top: 28 };
const BASE_SCALE = 1.15;
const CANVAS_MIN_HEIGHT = 180;

const CLIENT_ID = "client";
const NODE_FOCUS =
  "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-primary";
const DETAILS_SECTION = "px-3 py-3 sm:px-4";

const DetailsHeading = <M>(h: Html.H<M>, title: string, detail: string | null) =>
  h.div
    .class("mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5")
    .children(
      h.h3.class("text-sm font-medium text-foreground").children(title),
      detail === null ? null : h.span.class("text-muted-foreground").children(detail),
    );

/** apps/web's linksNote for a machine this browser reaches. */
function linksNote(entry: EnvironmentEntry, links: PeerLinkSummary, m: MFunctionType) {
  if (entry.phase !== "connected") return m(msg("Not connected, so its links are not shown."));
  if (!entry.primary)
    return m(msg("This app may not read the links {label} holds.", { label: entry.label }));
  switch (links._tag) {
    case "off":
      return m(
        msg("To link from {label}, turn on Linked environments in its Labs settings.", {
          label: entry.label,
        }),
      );
    case "error":
      return m(
        msg("Could not load the links {label} holds: {error}", { label: entry.label, error: "" }),
      );
    case "loading":
      return m(msg("Loading linked environments…"));
    case "loaded":
      return null;
  }
}

/** apps/web's FleetDetails: the summary, or the picked machine's row, links note and links. */
const MapDetails = <M, R>(
  h: Html.H<M>,
  options: {
    readonly environments: ReadonlyArray<EnvironmentEntry>;
    readonly links: PeerLinkSummary;
    readonly primaryMachine: EnvironmentMachineKind;
    readonly primaryVersion: string | null;
    readonly machines: Readonly<Record<string, MapMachine>>;
    readonly selection: string | null;
    readonly ticked: ReadonlyArray<string>;
    readonly onClearTicked: M;
    readonly connect?: ConnectMapOptions<M, R> | undefined;
    readonly m: MFunctionType;
  },
  count: number,
) => {
  const { m, environments } = options;
  const connectMachine = options.connect?.machines.find(
    (machine) => machine.environmentId === options.selection,
  );
  if (options.ticked.length === 0 && connectMachine !== undefined && options.connect) {
    return [
      options.connect.renderMachine(connectMachine.environmentId),
      h.div
        .class(DETAILS_SECTION, "space-y-3 border-t border-border/60")
        .children(
          h.p
            .class("max-w-2xl text-muted-foreground")
            .children(
              m(msg("Add {label} to this app to connect to it.", { label: connectMachine.label })),
            ),
        ),
    ];
  }
  if (options.ticked.length > 0) {
    return h.div.class(DETAILS_SECTION, "flex items-center gap-3").children(
      h.h3.class("text-sm font-medium text-foreground").children(
        m(
          msg("{count, plural, one {# machine selected} other {# machines selected}}", {
            count: options.ticked.length,
          }),
        ),
      ),
      Button(h, { size: "xs", variant: "ghost-muted", onPress: options.onClearTicked }).children(
        m(msg("Clear selection")),
      ),
    );
  }
  if (options.selection === CLIENT_ID) {
    return h.div.class(DETAILS_SECTION).children(
      DetailsHeading(
        h,
        clientLabel(m),
        m(
          msg("{connected} of {total} connected", {
            connected: environments.filter((entry) => entry.phase === "connected").length,
            total: count,
          }),
        ),
      ),
      h.p
        .class("text-muted-foreground")
        .children(m(msg("Each line from here is a saved route to an environment."))),
    );
  }
  const entry = environments.find((candidate) => candidate.environmentId === options.selection);
  if (entry === undefined) {
    return h.div
      .class(DETAILS_SECTION)
      .children(
        DetailsHeading(
          h,
          m(msg("{machines, plural, one {# machine} other {# machines}}", { machines: count })),
          null,
        ),
      );
  }
  const note = linksNote(entry, options.links, m);
  const outgoing = options.links._tag === "loaded" && entry.primary ? options.links.count : null;
  return [
    h.div
      .class("grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-2.5 sm:px-4")
      .children(
        MachineIcon(h, machineOf(entry, options)).attr("class", "size-4 text-muted-foreground"),
        h.div
          .class("min-w-0")
          .children(
            h.p.class("truncate text-sm font-medium text-foreground").children(entry.label),
            h.div
              .class("truncate text-xs text-muted-foreground")
              .children(
                [
                  entry.primary ? m(msg("This machine")) : (entry.address ?? routeLabel(entry, m)),
                  phaseText(entry.phase, m),
                  entry.primary
                    ? options.primaryVersion
                    : (options.machines[entry.environmentId]?.version ?? null),
                ]
                  .filter((part) => part !== null && part !== "")
                  .join(" · "),
              ),
          ),
      ),
    h.div.class(DETAILS_SECTION, "space-y-3 border-t border-border/60").children(
      note === null ? null : h.p.class("max-w-2xl text-muted-foreground").children(note),
      // apps/web's outgoing LinkList: its header row holds the place even without a title.
      h.section.children(
        h.div
          .class("mb-1 flex min-h-6 items-center gap-3")
          .children(
            outgoing === null
              ? null
              : h.h4
                  .class("font-medium text-foreground")
                  .children(
                    m(
                      msg(
                        "{count, plural, =0 {Links to no one} one {Links to # machine} other {Links to # machines}}",
                        { count: outgoing },
                      ),
                    ),
                  ),
          ),
      ),
      h.section.children(
        h.div.class("mb-1 flex min-h-6 items-center gap-3").children(
          h.h4.class("font-medium text-foreground").children(
            m(
              msg(
                "{count, plural, =0 {No known machine links here} one {Linked from # machine} other {Linked from # machines}}",
                {
                  count:
                    !entry.primary &&
                    options.links._tag === "loaded" &&
                    options.links.targets.includes(entry.environmentId)
                      ? 1
                      : 0,
                },
              ),
            ),
          ),
        ),
      ),
    ),
  ];
};

export const ConnectionsMap = <M, R = never>(
  h: Html.H<M>,
  options: {
    readonly environments: ReadonlyArray<EnvironmentEntry>;
    readonly links: PeerLinkSummary;
    readonly query: string;
    readonly zoom: number;
    readonly primaryMachine: EnvironmentMachineKind;
    readonly primaryVersion: string | null;
    readonly machines: Readonly<Record<string, MapMachine>>;
    readonly selection: string | null;
    readonly panX: number;
    readonly panY: number;
    /** Machines picked with a Shift-drag box. */
    readonly ticked: ReadonlyArray<string>;
    readonly helpOpen: boolean;
    readonly onSelect: (id: string) => M;
    readonly onQuery: (value: string) => M;
    readonly onZoomIn: M;
    readonly onZoomOut: M;
    readonly onFit: M;
    readonly onGesture: (gesture: MapGesture) => M;
    readonly onDeselect: M;
    readonly onClearTicked: M;
    readonly onHelp: (open: boolean) => M;
    /** T3 Connect machines not added here, drawn after the saved ones; absent without Connect. */
    readonly connect?: ConnectMapOptions<M, R> | undefined;
    readonly m: MFunctionType;
  },
) => {
  const { environments, m } = options;
  const connectMachines = options.connect?.machines ?? [];
  const count = environments.length + connectMachines.length;
  const columnHeight = Math.max(1, count) * (MACHINE.height + MACHINE.gap) - MACHINE.gap;
  const innerHeight = MACHINE.top + columnHeight;
  const innerWidth = MACHINE.left + MACHINE.width;
  const clientTop = MACHINE.top + columnHeight / 2 - CLIENT.height / 2;
  const clientMid = clientTop + CLIENT.height / 2;
  const scale = BASE_SCALE * options.zoom;
  const canvasHeight = Math.max(CANVAS_MIN_HEIGHT, Math.round(innerHeight * scale + 60));
  const translateY = (canvasHeight - innerHeight * scale) / 2;
  const grid = 24 * scale;
  const query = options.query.trim().toLowerCase();
  const matches = (entry: EnvironmentEntry) =>
    query.length === 0 || entry.label.toLowerCase().includes(query);
  const wireStart = CLIENT.left + CLIENT.width;
  return [
    h.div
      .class(
        "flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-t-xl border-b border-border/60 bg-background/50 px-3 py-1.5",
      )
      .children(
        h.div.class("w-48").children(
          h.div
            .class(
              "relative inline-flex h-7 w-full min-w-0 items-center rounded-[var(--control-radius)] border border-input bg-background text-sm text-foreground shadow-xs/5 sm:h-7 dark:bg-input/32",
            )
            .children(
              h.span
                .class("flex shrink-0 items-center ps-2 text-muted-foreground")
                .children(LucideIcon(h, Search, { size: 16 })),
              h.input
                .attr("type", "search")
                .attr("aria-label", m(msg("Find a machine on the map")))
                .attr("placeholder", m(msg("Find a machine")))
                .class(
                  "h-6.5 w-full min-w-0 rounded-[inherit] bg-transparent px-[calc(--spacing(2.5)-1px)] text-sm leading-6.5 outline-none placeholder:text-placeholder",
                )
                .value(options.query)
                .on("input", ({ value }) => options.onQuery(value)),
            ),
        ),
        h.p
          .attr("role", "status")
          .class("min-w-0 text-2xs text-muted-foreground")
          .children(
            query.length === 0
              ? null
              : m(
                  msg("{count, plural, one {# match} other {# matches}}", {
                    count: environments.filter(matches).length,
                  }),
                ),
          ),
        h.div.class("ml-auto flex items-center gap-2").children(
          Popover.Root(h, {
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
                        h.li.children(m(msg("Shift-click or Shift-drag to select several"))),
                        h.li.children(m(msg("A link reaches one machine and stops there."))),
                      ),
                  ],
                }),
              ),
          }),
        ),
      ),
    h.div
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
        if (key === "Escape" && (options.selection !== null || options.ticked.length > 0)) {
          return options.onDeselect;
        }
        return undefined;
      })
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
                `top:${translateY}px;width:${innerWidth}px;height:${innerHeight}px;transform:translateX(-50%) scale(${scale})`,
              )
              .children(
                h.div
                  .attr("role", "group")
                  .attr("aria-label", m(msg("Map of your machines")))
                  .children(
                    h.p
                      .attr("aria-hidden", "true")
                      .class(
                        "absolute top-0 whitespace-nowrap text-2xs font-medium text-muted-foreground",
                      )
                      .attr("style", `left:${CLIENT.left}px`)
                      .children(m(msg("This app"))),
                    h.p
                      .attr("aria-hidden", "true")
                      .class(
                        "absolute top-0 whitespace-nowrap text-2xs font-medium text-muted-foreground",
                      )
                      .attr("style", `left:${MACHINE.left}px`)
                      .children(m(msg("Environments"))),
                    svg(h)
                      .attrs({
                        class: "absolute top-0 left-0 overflow-visible",
                        width: String(innerWidth),
                        height: String(innerHeight),
                      })
                      .children(
                        environments.map((entry, index) => {
                          const state = routeState(entry.phase);
                          const y =
                            MACHINE.top +
                            index * (MACHINE.height + MACHINE.gap) +
                            MACHINE.height / 2;
                          const bend = (wireStart + MACHINE.left) / 2;
                          return svgPath(h, {
                            d: `M${wireStart} ${clientMid}C${bend} ${clientMid} ${bend} ${y} ${bend + 56} ${y}H${MACHINE.left}`,
                            fill: "none",
                            stroke: "currentColor",
                            "stroke-width": String(ROUTE_STYLES[state].width),
                            class: `${ROUTE_STYLES[state].wire}${matches(entry) ? "" : " opacity-30"}`,
                            ...(ROUTE_STYLES[state].dash
                              ? { "stroke-dasharray": ROUTE_STYLES[state].dash }
                              : {}),
                          }).key(`wire:${entry.environmentId}`);
                        }),
                      ),
                    ...environments.map((entry, index) => {
                      const state = routeState(entry.phase);
                      const y =
                        MACHINE.top + index * (MACHINE.height + MACHINE.gap) + MACHINE.height / 2;
                      return h.span
                        .key(`pill:${entry.environmentId}`)
                        .class(
                          "absolute z-1 flex items-center justify-center rounded-full border bg-background px-1.5 text-2xs leading-none",
                          ROUTE_STYLES[state].pill,
                          matches(entry) ? "" : "opacity-30",
                        )
                        .attr("style", `left:260px;top:${y - 9}px;width:88px;height:18px`)
                        .children(h.span.class("truncate").children(routeLabel(entry, m)));
                    }),
                    h.button
                      .attr("type", "button")
                      .attr("aria-label", clientLabel(m))
                      .attr(MAP_ITEM_ATTRIBUTE, CLIENT_ID)
                      .attr("aria-pressed", options.selection === CLIENT_ID ? "true" : "false")
                      .class(
                        "absolute flex cursor-pointer items-center gap-2 rounded-full border border-foreground/25 bg-card px-3.5 text-left text-foreground outline-none hover:border-foreground/50",
                        NODE_FOCUS,
                      )
                      .on("click", () => options.onSelect(CLIENT_ID))
                      .attr(
                        "style",
                        `left:${CLIENT.left}px;top:${clientTop}px;width:${CLIENT.width}px;height:${CLIENT.height}px`,
                      )
                      .children(
                        LucideIcon(h, isElectron ? AppWindow : Globe, { size: 16 }).attr(
                          "class",
                          "size-4 shrink-0 text-muted-foreground",
                        ),
                        h.span.class("truncate text-xs font-semibold").children(clientLabel(m)),
                      ),
                    ...environments.map((entry, index) =>
                      h.button
                        .key(`node:${entry.environmentId}`)
                        .attr("type", "button")
                        .attr(MAP_ITEM_ATTRIBUTE, entry.environmentId)
                        .attr(
                          "data-ticked",
                          options.ticked.includes(entry.environmentId) ? "" : undefined,
                        )
                        .attr(
                          "aria-label",
                          `${entry.label}, ${nodeSubtitle(entry, options.links, m)}`,
                        )
                        .attr(
                          "aria-pressed",
                          options.selection === entry.environmentId ? "true" : "false",
                        )
                        .class(
                          "absolute flex cursor-pointer items-center gap-2 rounded-lg border border-foreground/20 bg-card px-2.5 text-left text-card-foreground shadow-sm/5 data-ticked:border-primary data-ticked:bg-primary/5",
                          NODE_FOCUS,
                          matches(entry) ? "" : "opacity-30",
                        )
                        .on("click", ({ shift }) =>
                          shift
                            ? options.onGesture({ _tag: "Boxed", ids: [entry.environmentId] })
                            : options.onSelect(entry.environmentId),
                        )
                        .attr(
                          "style",
                          `left:${MACHINE.left}px;top:${MACHINE.top + index * (MACHINE.height + MACHINE.gap)}px;width:${MACHINE.width}px;height:${MACHINE.height}px`,
                        )
                        .children(
                          h.span
                            .class(
                              "relative flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/80",
                            )
                            .children(
                              MachineIcon(h, machineOf(entry, options), 14),
                              h.span.class(
                                "absolute -right-1 -bottom-1 size-2.5 rounded-full border-2 border-card",
                                entry.phase === "connected"
                                  ? "bg-success"
                                  : entry.phase === "connecting" || entry.phase === "backoff"
                                    ? "bg-warning"
                                    : "bg-muted-foreground/50",
                              ),
                            ),
                          h.span
                            .class("min-w-0 flex-1 pr-1.5")
                            .children(
                              h.span
                                .class(
                                  "line-clamp-2 text-xs leading-4 font-semibold [overflow-wrap:anywhere]",
                                )
                                .children(entry.label),
                              h.span
                                .class("block truncate text-2xs leading-4 text-muted-foreground")
                                .children(nodeSubtitle(entry, options.links, m)),
                            ),
                        ),
                    ),
                    ...connectMachines.map((machine, offset) => {
                      const status = `${m(msg("Not added"))} · ${connectAvailabilityText(machine.availability, m)}`;
                      return h.button
                        .key(`connect:${machine.environmentId}`)
                        .attr("type", "button")
                        .attr(MAP_ITEM_ATTRIBUTE, machine.environmentId)
                        .attr(
                          "aria-label",
                          m(
                            msg(
                              "{label}, on your T3 Connect account, not added to this app. {status}",
                              {
                                label: machine.label,
                                status: connectAvailabilityText(machine.availability, m),
                              },
                            ),
                          ),
                        )
                        .attr(
                          "aria-pressed",
                          options.selection === machine.environmentId ? "true" : "false",
                        )
                        .class(
                          "absolute flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-foreground/30 bg-card/60 px-2.5 text-left hover:border-foreground/55",
                          NODE_FOCUS,
                          query.length === 0 || machine.label.toLowerCase().includes(query)
                            ? ""
                            : "opacity-30",
                        )
                        .on("click", () => options.onSelect(machine.environmentId))
                        .attr(
                          "style",
                          `left:${MACHINE.left}px;top:${MACHINE.top + (environments.length + offset) * (MACHINE.height + MACHINE.gap)}px;width:${MACHINE.width}px;height:${MACHINE.height}px`,
                        )
                        .children(
                          LucideIcon(h, Cloud, { size: 16 }).attr(
                            "class",
                            "size-4 shrink-0 text-muted-foreground",
                          ),
                          h.span
                            .class("min-w-0 flex-1")
                            .children(
                              h.span
                                .class(
                                  "block truncate text-xs leading-4 font-semibold text-foreground",
                                )
                                .children(machine.label),
                              h.span
                                .class("block truncate text-2xs leading-4 text-muted-foreground")
                                .children(status),
                            ),
                        );
                    }),
                  ),
              ),
          ),
      ),
    h.div.class("flex items-center justify-between gap-3 bg-background/50 px-3 py-1").children(
      h.ul
        .attr("aria-label", m(msg("How to read the lines")))
        .class(
          "flex min-w-0 items-center gap-x-3 overflow-clip whitespace-nowrap text-2xs text-muted-foreground",
        )
        .children(
          h.li
            .class("flex items-center gap-1.5")
            .children(LegendSample(h, "in-use"), m(msg("In use"))),
          h.li.class("flex items-center gap-1.5").children(
            LegendSample(h, "standby"),
            m(
              msg("Standby", {
                $context: "a network route that is saved but not carrying traffic",
              }),
            ),
          ),
          h.li
            .class("flex items-center gap-1.5")
            .children(LegendSample(h, "down"), m(msg("Offline"))),
          h.li.class("flex items-center gap-1.5").children(
            svg(h)
              .attrs({ viewBox: "0 0 22 6", class: "h-1.5 w-5.5 text-foreground/70" })
              .children(svgPath(h, { d: "M0 3L22 0.5V5.5Z", fill: "currentColor" })),
            m(
              msg("Link", {
                $context: "noun, in a map legend: a line joining two linked machines",
              }),
            ),
          ),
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
    ),
    h.div
      .attr("role", "group")
      .attr("aria-label", m(msg("Details")))
      .class("min-h-20 border-t border-border/60 text-xs")
      .children(
        options.connect?.problem
          ? h.div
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
                    options.connect.problem,
                  ),
                Button(h, {
                  size: "xs",
                  variant: "outline",
                  onPress: options.connect.onRetry,
                }).children(m(msg("Try again"))),
              )
          : null,
        MapDetails(h, options, environments.length),
      ),
  ];
};
