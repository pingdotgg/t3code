import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import type { PullRequestRoutingPermission } from "@t3tools/client-runtime/connection";
import {
  ENVIRONMENT_MACHINE_KINDS,
  type EnvironmentMachineKind,
} from "@t3tools/contracts/environment";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { msg, part, plural } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { ChevronRight, Ellipsis, GripVertical, Pencil, Pin, PinOff, Plus, Route, X } from "lucide";

import type { ConnectionDiagnosisView, EnvironmentEntry } from "../../../services/Environments.ts";
import {
  Button,
  LucideIcon,
  Menu,
  NativeSelect,
  Select,
  Switch,
  Tooltip,
} from "../../../ui/index.ts";
import { MACHINE_KIND_LABELS, MachineIcon } from "../AgentsMachineIcon.ts";
import { serverIsBehind } from "../../../domain/updates/updateEverything.logic.ts";
import { CLIENT_VERSION, OutdatedServerUpdateAction, ServerUpdateAction } from "./ServerUpdate.ts";
import type { SessionGrantsResult } from "./connectionsData.ts";

// apps/web/src/components/settings/itemRows.ts.
export const ITEM_ROW = "first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4";

const DISCLOSURE =
  "inline-flex shrink-0 items-center gap-0.5 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

/** A saved machine's own config: what it calls itself and which kind it detected. */
export interface SavedMachine {
  readonly machine: EnvironmentMachineKind;
  readonly detected: string | null;
  readonly version: string;
}

/** apps/web's savedBackendStatus, over the supervisor phase this client keeps. */
/** A host's version as apps/web shows it: marked as last known while the host is not connected. */
export function shownHostVersion(
  env: Pick<EnvironmentEntry, "phase">,
  version: string | null,
  m: Messages,
): string | null {
  if (version === null) return null;
  return env.phase === "connected" ? version : m(msg`Last known host version ${{ version }}`);
}

export function savedStatus(
  env: EnvironmentEntry,
  m: Messages,
): { readonly text: string; readonly tone: "muted" | "error" } {
  if (env.enabled === false && env.unsupported !== true) {
    return { text: m(msg({ context: "environment switched off" })`Off`), tone: "muted" };
  }
  const error = env.error === null ? null : m(env.error);
  if (env.unsupported === true) return { text: m(msg("Client not supported")), tone: "muted" };
  if (env.awaitingApproval === true) {
    return { text: error ?? m(msg("Waiting for approval")), tone: "muted" };
  }
  switch (env.phase) {
    case "connected":
      return { text: m(msg("Connected")), tone: "muted" };
    case "connecting":
      return { text: m(msg("Connecting")), tone: "muted" };
    case "backoff":
      return {
        text: error ? m(msg`Reconnecting: ${{ error }}`) : m(msg("Reconnecting")),
        tone: "error",
      };
    case "blocked":
      return {
        text: error ? m(msg`Connection failed: ${{ error }}`) : m(msg("Connection failed")),
        tone: "error",
      };
    case "offline":
      return { text: m(msg("Offline")), tone: "muted" };
    default:
      return { text: m(msg("Not connected")), tone: "muted" };
  }
}

/** The diagnosis in the viewer's language, as plain text for a bug report. */
export function diagnosisText(
  label: string,
  diagnosis: ConnectionDiagnosisView,
  m: Messages,
): string {
  const mark = { ok: "✓", failed: "✕", unchecked: "–" } as const;
  return [
    `T3 Code connection to ${label}: ${m(diagnosis.headline)}`,
    "",
    ...diagnosis.hops.map((hop) => `${m(hop.label)}: ${mark[hop.result]}`),
    "",
    ...diagnosis.facts.map(([fact, value]) => `${m(fact)}: ${m(value)}`),
    ...(diagnosis.moreInfoUrl ? ["", `More info: ${diagnosis.moreInfoUrl}`] : []),
  ].join("\n");
}

const retryText = (retryAt: number, now: number, m: Messages) => {
  const seconds = Math.ceil((retryAt - now) / 1_000);
  return seconds > 0 ? m(msg`retrying in ${{ seconds }}s`) : m(msg("retrying"));
};

const Chevron = <M>(h: Html.H<M>, open: boolean) =>
  LucideIcon(h, ChevronRight, { size: 12 }).attr(
    "class",
    open ? "size-3 shrink-0 rotate-90" : "size-3 shrink-0",
  );

export interface SavedRowState {
  readonly env: EnvironmentEntry;
  readonly machine: SavedMachine | null;
  readonly menuOpen: boolean;
  readonly iconMenuOpen: boolean;
  readonly routesOpen: boolean;
  readonly permissionsOpen: boolean;
  readonly diagnosisOpen: boolean;
  /** Undefined while not asked for, null while loading. */
  readonly grants: SessionGrantsResult | null | undefined;
  readonly busy: boolean;
  readonly now: number;
  /** The route this page is pairing directly, if any. */
  readonly pairingRouteId?: string | null | undefined;
}

export interface SavedRowActions<M> {
  readonly onOpenMenu: M;
  readonly onCloseMenu: M;
  readonly onPick: (value: string) => M;
  readonly onIconMenu: (open: boolean) => M;
  readonly onPickIcon: (value: string) => M;
  readonly onToggleRoutes: M;
  readonly onTogglePermissions: M;
  readonly onToggleDiagnosis: M;
  readonly onSetEnabled: (enabled: boolean) => M;
  readonly onSetPinned: (pinned: boolean) => M;
  readonly onRetry: M;
  /** Loads the page again, the only recovery from a T3 Connect sign-in that never loaded. */
  readonly onReload: M;
  readonly onCopyDiagnostics: (text: string) => M;
  readonly onAddRoute: M;
  readonly onRemoveRoute: (routeId: string, question: string) => M;
  readonly onPairDirectly: (routeId: string) => M;
  /** The routes' new preference order, preferred first. */
  readonly onReorderRoutes: (routeIds: ReadonlyArray<string>) => M;
}

const ROUTE_DRAG_TYPE = "application/x-t3-environment-route";
// Discovery can move a different route under a stationary pointer, so a drop only counts in the
// order its drag started from.
const ROUTE_ORDER_DRAG_TYPE = "application/x-t3-environment-route-order";

/** `order` with the route at `from` moved to `to`. */
export const movedRoute = (order: ReadonlyArray<string>, from: number, to: number) => {
  const next = [...order];
  const [moved] = next.splice(from, 1);
  if (moved !== undefined) next.splice(to, 0, moved);
  return next;
};

/** apps/web's SavedBackendListRow: status, routes, permissions, diagnosis, switch and actions. */
export const SavedRow = <M>(
  h: Html.H<M>,
  state: SavedRowState,
  actions: SavedRowActions<M>,
  m: Messages,
) => {
  const { env } = state;
  const enabled = env.enabled !== false && env.unsupported !== true;
  const status = savedStatus(env, m);
  const diagnosis = enabled ? (env.diagnosis ?? null) : null;
  const routes = env.routes ?? [];
  const serverVersion = state.machine?.version ?? null;
  const behind = enabled && serverVersion !== null && serverIsBehind(serverVersion, CLIENT_VERSION);
  const lastKnown = env.phase === "connected" ? null : shownHostVersion(env, serverVersion, m);
  // apps/web: transport · status (the diagnosis headline names a failure) · version when behind.
  const transport = transportText(env, m);
  const subtitle = [
    transport,
    diagnosis === null ? status.text : null,
    behind ? (lastKnown ?? serverVersion) : null,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");
  const statusTooltip = `${
    env.unsupported === true || enabled ? status.text : m(msg("Switched off"))
  }${
    behind
      ? `\n${lastKnown ?? m(msg`Update available: ${{ serverVersion }} → ${{ clientVersion: CLIENT_VERSION }}`)}`
      : ""
  }`;
  const pinned = env.pinned === true;
  const pinLabel = pinned
    ? m(msg({ context: "verb, unpin an environment" })`Unpin`)
    : m(msg({ context: "verb, pin an environment" })`Pin`);
  const menuItems = [
    { value: "pin", label: pinLabel },
    { value: "icon", label: m(msg("Icon")) },
    { value: "rename", label: m(msg("Rename…")) },
    { value: "routes", label: state.routesOpen ? m(msg("Hide routes")) : m(msg("Routes")) },
    ...(env.mcpUrl ? [{ value: "mcp", label: m(msg("Copy MCP URL")) }] : []),
    ...(env.traceId ? [{ value: "trace", label: m(msg("Copy trace ID")) }] : []),
    {
      value: "remove",
      label: state.busy ? m(msg("Removing…")) : m(msg("Remove from this device…")),
    },
  ];
  const kind = state.machine?.machine ?? "server";
  const attempt = env.attempt ?? 0;
  const retryAt = env.retryAt ?? null;
  return h.div
    .key(env.environmentId)
    .class(ITEM_ROW)
    .children(
      h.div.class("flex min-w-0 items-center gap-3").children(
        h.span
          .class(
            "relative flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/80",
            enabled ? "" : "opacity-60",
          )
          .children(MachineIcon(h, kind)),
        h.div.class("min-w-0 flex-1").children(
          h.h3
            .class(
              "truncate text-sm font-medium",
              enabled ? "text-foreground" : "text-muted-foreground",
            )
            .attr("dir", textDirection(env.label))
            .children(env.label),
          h.p.class("flex min-w-0 items-center gap-1 text-xs text-muted-foreground").children(
            h.span
              .attr("title", statusTooltip)
              .class(
                "min-w-0 truncate",
                enabled && status.tone === "error" && diagnosis === null ? "text-destructive" : "",
              )
              .children(subtitle),
            h.span.attr("aria-hidden", "true").class("shrink-0").children("·"),
            h.button
              .attr("type", "button")
              .attr("aria-expanded", state.routesOpen ? "true" : "false")
              .class(DISCLOSURE)
              .on("click", () => actions.onToggleRoutes)
              .children(
                routes.length === 1
                  ? m(msg("Routes"))
                  : m(
                      msg`${plural({ count: routes.length }, { one: part`${{ count: routes.length }} route`, other: part`${{ count: routes.length }} routes` })}`,
                    ),
                Chevron(h, state.routesOpen),
              ),
            h.span.attr("aria-hidden", "true").class("shrink-0").children("·"),
            h.button
              .attr("type", "button")
              .attr("aria-expanded", state.permissionsOpen ? "true" : "false")
              .class(DISCLOSURE)
              .on("click", () => actions.onTogglePermissions)
              .children(m(msg("Permissions")), Chevron(h, state.permissionsOpen)),
          ),
          diagnosis === null
            ? null
            : h.div.class("text-xs").children(
                h.p.class("text-destructive").children(m(diagnosis.headline)),
                h.p.class("flex flex-wrap items-center gap-1 text-muted-foreground").children(
                  retryAt === null ? null : h.span.children(retryText(retryAt, state.now, m)),
                  retryAt !== null && attempt > 0
                    ? h.span.attr("aria-hidden", "true").children("·")
                    : null,
                  attempt > 0 ? h.span.children(m(msg`attempt ${{ attempt }}`)) : null,
                  retryAt !== null || attempt > 0
                    ? h.span.attr("aria-hidden", "true").children("·")
                    : null,
                  h.button
                    .attr("type", "button")
                    .attr("aria-expanded", state.diagnosisOpen ? "true" : "false")
                    .class(DISCLOSURE)
                    .on("click", () => actions.onToggleDiagnosis)
                    .children(m(msg("Details")), Chevron(h, state.diagnosisOpen)),
                ),
              ),
          h.div.class("max-w-md").children(
            ServerUpdateAction(h, {
              key: `server-update-progress:${env.environmentId}`,
              props: {
                environmentId: env.environmentId,
                label: env.label,
                appearance: "icon",
                part: "progress",
              },
            }),
          ),
        ),
        // apps/web: a host that refuses this client is updated over a bare socket.
        env.unsupported === true && env.serverUpdateRequired === true
          ? OutdatedServerUpdateAction(h, {
              key: `outdated-update:${env.environmentId}`,
              props: {
                environmentId: env.environmentId,
                label: env.label,
                switchedOn: env.enabled !== false,
              },
            })
          : null,
        enabled
          ? ServerUpdateAction(h, {
              key: `server-update:${env.environmentId}`,
              props: { environmentId: env.environmentId, label: env.label, appearance: "icon" },
            })
          : null,
        Tooltip.Trigger(h, {
          key: `pin:${env.environmentId}`,
          label: pinLabel,
          render: (trigger) =>
            Button(h, {
              variant: "ghost-muted",
              size: "icon-xs",
              disabled: state.busy,
              element: trigger(h.button),
              onPress: actions.onSetPinned(!pinned),
            })
              .attr("aria-pressed", pinned ? "true" : "false")
              .attr(
                "aria-label",
                pinned
                  ? m(msg`Unpin ${{ label: env.label }}`)
                  : m(msg`Pin ${{ label: env.label }}`),
              )
              .class("group/pin")
              .children(
                pinned
                  ? [
                      h.span
                        .key("pinned")
                        .class("inline-flex text-foreground group-hover/pin:hidden")
                        .children(LucideIcon(h, Pin, { size: 14 }).attr("fill", "currentColor")),
                      h.span
                        .key("unpin")
                        .class("hidden group-hover/pin:inline-flex")
                        .children(LucideIcon(h, PinOff, { size: 14 })),
                    ]
                  : h.span
                      .class(
                        "inline-flex text-muted-foreground/55 group-hover/env-row:text-muted-foreground group-hover/pin:text-foreground",
                      )
                      .children(LucideIcon(h, Pin, { size: 14 })),
              ),
        }),
        // apps/web's switch tooltip: what toggling does, or why it cannot.
        h.span
          .class("inline-flex")
          .attr(
            "title",
            env.blocked === true
              ? m(msg("Client not supported"))
              : enabled
                ? m(msg("Switch off"))
                : m(msg("Switch on")),
          )
          .children(
            Switch(h, {
              size: "sm",
              checked: enabled,
              disabled: state.busy || env.blocked === true,
              label: enabled
                ? m(msg`Switch off ${{ label: env.label }}`)
                : m(msg`Switch on ${{ label: env.label }}`),
              onCheckedChange: actions.onSetEnabled,
            }),
          ),
        EnvironmentActionsMenu(
          h,
          state,
          actions,
          menuItems,
          m(msg`More actions for ${{ label: env.label }}`),
          m,
        ),
      ),
      diagnosis !== null && state.diagnosisOpen
        ? DiagnosisPanel(
            h,
            env.label,
            diagnosis,
            env.relayOnly === true,
            env.signInMissing === true,
            actions,
            m,
          )
        : null,
      state.routesOpen ? RoutesPanel(h, env, actions, state.pairingRouteId ?? null, m) : null,
      state.permissionsOpen ? PermissionsPanel(h, env, state.grants, m) : null,
    );
};

/** apps/web's EnvironmentActionsMenu: Pin, Icon, Rename, then what `items` add. */
const EnvironmentActionsMenu = <M>(
  h: Html.H<M>,
  state: SavedRowState,
  actions: SavedRowActions<M>,
  menuItems: ReadonlyArray<{ readonly value: string; readonly label: string }>,
  ariaLabel: string,
  m: Messages,
) => {
  const { env } = state;
  const pinned = env.pinned === true;
  const pinLabel = menuItems.find((item) => item.value === "pin")?.label ?? "";
  return Menu.Root(h, {
    key: `environment-menu-${env.environmentId}`,
    props: { open: state.menuOpen, items: menuItems, side: "bottom", align: "end" },
    onEmit: Menu.events(h, {
      onOpen: () => actions.onOpenMenu,
      onClose: () => actions.onCloseMenu,
      onPick: (value) =>
        value === "icon"
          ? undefined
          : value === "pin"
            ? actions.onSetPinned(!pinned)
            : actions.onPick(value),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          disabled: state.busy,
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", ariaLabel)
          .children(LucideIcon(h, Ellipsis, { size: 14 })),
        Menu.Popup(h, menu).children(
          Menu.Item(h, menu, { value: "pin" })
            .key("pin")
            .children(LucideIcon(h, pinned ? PinOff : Pin, { size: 16 }), pinLabel),
          IconSubmenu(h, menu, state, actions, m),
          menuItems.flatMap((item) =>
            item.value === "icon" || item.value === "pin"
              ? []
              : [
                  item.value === "remove" ? Menu.Separator(h, menu).key("separator") : null,
                  Menu.Item(h, menu, {
                    value: item.value,
                    variant: item.value === "remove" ? "destructive" : "default",
                  })
                    .key(item.value)
                    .children(
                      item.value === "routes"
                        ? LucideIcon(h, Route, { size: 16 })
                        : item.value === "rename"
                          ? LucideIcon(h, Pencil, { size: 16 })
                          : null,
                      item.label,
                    ),
                ],
          ),
        ),
      ),
  });
};

/** apps/web's LocalEnvironmentRow: this machine, which is pinned, named and drawn as a saved one. */
export const LocalRow = <M>(
  h: Html.H<M>,
  state: SavedRowState,
  actions: SavedRowActions<M>,
  m: Messages,
) => {
  const { env } = state;
  const pinLabel =
    env.pinned === true
      ? m(msg({ context: "verb, unpin an environment" })`Unpin`)
      : m(msg({ context: "verb, pin an environment" })`Pin`);
  const subtitle = [
    transportText(env, m),
    savedStatus(env, m).text,
    shownHostVersion(env, state.machine?.version ?? null, m),
  ]
    .filter((part) => part !== null && part !== "")
    .join(" · ");
  return h.div
    .key(env.environmentId)
    .class(ITEM_ROW)
    .children(
      h.div.class("flex min-w-0 items-center gap-3").children(
        h.span
          .class(
            "relative flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/80",
          )
          .children(MachineIcon(h, state.machine?.machine ?? "server")),
        h.div
          .class("min-w-0 flex-1")
          .children(
            h.h3
              .class("truncate text-sm font-medium text-foreground")
              .attr("dir", textDirection(env.label))
              .children(env.label),
            h.p.class("truncate text-xs text-muted-foreground").children(subtitle),
          ),
        EnvironmentActionsMenu(
          h,
          state,
          actions,
          [
            { value: "pin", label: pinLabel },
            { value: "icon", label: m(msg("Icon")) },
            { value: "rename", label: m(msg("Rename…")) },
          ],
          m(msg("More actions for this machine")),
          m,
        ),
      ),
    );
};

const IconSubmenu = <M>(
  h: Html.H<M>,
  menu: Parameters<typeof Menu.Popup>[1] & Parameters<typeof Menu.Item>[1],
  state: SavedRowState,
  actions: SavedRowActions<M>,
  m: Messages,
) => {
  const connected = state.env.phase === "connected" && state.machine !== null;
  const detected = state.machine?.detected ?? "server";
  return Menu.Root(h, {
    key: `environment-icon-${state.env.environmentId}`,
    props: {
      open: state.iconMenuOpen,
      items: ENVIRONMENT_MACHINE_KINDS.map((kind) => ({
        value: kind,
        label: m(MACHINE_KIND_LABELS[kind]),
        disabled: !connected,
      })),
      parentItem: "icon",
    },
    onEmit: Menu.events(h, {
      onOpen: () => actions.onIconMenu(true),
      onClose: () => actions.onIconMenu(false),
      onPick: (value) => actions.onPickIcon(value),
    }),
    view: (submenu) =>
      h.div.class("contents").children(
        Menu.SubmenuTrigger(h, menu, submenu, {
          value: "icon",
          onOpen: actions.onIconMenu(true),
        }).children(
          MachineIcon(h, state.machine?.machine ?? "server", 16),
          m(msg("Icon")),
          Menu.SubmenuChevron(h),
        ),
        Menu.Popup(h, submenu).children(
          connected
            ? null
            : h.p
                .class("max-w-56 px-2 py-1.5 text-xs text-muted-foreground")
                .children(m(msg("Connect to this environment to change its icon."))),
          ENVIRONMENT_MACHINE_KINDS.map((kind) =>
            Menu.Item(h, submenu, { value: kind, selected: state.machine?.machine === kind })
              .key(kind)
              .children(
                MachineIcon(h, kind, 14),
                h.span.class("min-w-0 flex-1 truncate").children(m(MACHINE_KIND_LABELS[kind])),
                kind === detected
                  ? h.span
                      .class("shrink-0 text-xs text-muted-foreground")
                      .children(
                        state.machine?.detected
                          ? m(msg({ context: "machine kind detected automatically" })`detected`)
                          : m(msg({ context: "machine kind used when none is detected" })`default`),
                      )
                  : null,
              ),
          ),
        ),
      ),
  });
};

const HOP_MARK = { ok: "✓", failed: "✕", unchecked: "–" } as const;

/** apps/web's ConnectionDiagnosisPanel: hops in order, what to try, the facts and actions. */
const DiagnosisPanel = <M>(
  h: Html.H<M>,
  label: string,
  diagnosis: ConnectionDiagnosisView,
  relayOnly: boolean,
  reloadsToRetry: boolean,
  actions: SavedRowActions<M>,
  m: Messages,
) =>
  h.div.class("mt-2 grid gap-3 border-t border-border/50 pt-2 text-xs").children(
    h.ol.class("grid gap-0.5").children(
      diagnosis.hops.map((hop) =>
        h.li
          .key(hop.hop)
          .class(
            "flex gap-2",
            hop.result === "failed" ? "text-destructive" : "text-muted-foreground",
          )
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class("w-3 text-center")
              .children(HOP_MARK[hop.result]),
            h.span.class(hop.result === "ok" ? "text-foreground" : "").children(m(hop.label)),
            h.span.children(
              hop.result === "failed"
                ? m(msg({ context: "connection hop status" })`Failed`)
                : hop.result === "unchecked"
                  ? m(msg("Not checked"))
                  : "",
            ),
          ),
      ),
    ),
    h.div.children(
      h.p.class("font-medium text-foreground").children(m(msg("What to try"))),
      h.ol
        .class("list-decimal pl-4 text-muted-foreground")
        .children(diagnosis.steps.map((step, index) => h.li.key(String(index)).children(m(step)))),
      diagnosis.moreInfoUrl
        ? h.a
            .attr("href", diagnosis.moreInfoUrl)
            .attr("target", "_blank")
            .attr("rel", "noreferrer")
            .class("text-muted-foreground underline underline-offset-2 hover:text-foreground")
            .children(m(msg("More info")))
        : null,
    ),
    h.dl
      .class("grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 font-mono text-muted-foreground")
      .children(
        diagnosis.facts.map(([fact, value]) =>
          h.div
            .key(fact)
            .class("contents")
            .children(
              h.dt.children(m(fact)),
              h.dd.class("break-all text-foreground").children(m(value)),
            ),
        ),
      ),
    h.div.class("flex flex-wrap gap-2").children(
      Button(h, {
        size: "xs",
        variant: "outline",
        onPress: reloadsToRetry ? actions.onReload : actions.onRetry,
      }).children(reloadsToRetry ? m(msg("Reload")) : m(msg("Retry now"))),
      Button(h, {
        size: "xs",
        variant: "outline",
        onPress: actions.onCopyDiagnostics(diagnosisText(label, diagnosis, m)),
      }).children(m(msg("Copy diagnostics"))),
      relayOnly
        ? Button(h, { size: "xs", variant: "outline", onPress: actions.onAddRoute }).children(
            m(msg("Add direct route")),
          )
        : null,
    ),
  );

/** apps/web's EnvironmentRoutesList, preferred first: drag a grip, or press its arrow keys. */
const RoutesPanel = <M>(
  h: Html.H<M>,
  env: EnvironmentEntry,
  actions: SavedRowActions<M>,
  pairingRouteId: string | null,
  m: Messages,
) =>
  h.div.class("mt-2 border-t border-border/50 py-2").children(
    h.ol
      .attr("aria-label", m(msg`Routes to ${{ environment: env.label }}, preferred first`))
      .children(
        (env.routes ?? []).map((route, index, routes) => {
          const routeLabel = m(route.label);
          const order = routes.map((entry) => entry.routeId);
          const move = (to: number) =>
            to < 0 || to >= order.length || to === index
              ? undefined
              : actions.onReorderRoutes(movedRoute(order, index, to));
          return h.li
            .key(route.routeId)
            .class("flex items-center gap-2 py-2")
            .dropTarget({ accepts: [ROUTE_DRAG_TYPE], dropEffect: "move" })
            .on("drop", ({ data }) => {
              const from = order.indexOf(data[ROUTE_DRAG_TYPE] ?? "");
              return from === -1 ||
                from === index ||
                data[ROUTE_ORDER_DRAG_TYPE] !== order.join("\n")
                ? undefined
                : actions.onReorderRoutes(movedRoute(order, from, index));
            })
            .children(
              h.div.class("min-w-0 flex-1").children(
                h.p
                  .class("flex items-center gap-1.5 text-xs font-medium text-foreground")
                  .children(
                    routeLabel,
                    route.inUse
                      ? h.span
                          .class(
                            "rounded-sm bg-success/12 px-1 text-2xs font-normal text-success-foreground",
                          )
                          .children(m(msg("In use")))
                      : null,
                    route.refused
                      ? h.span
                          .class(
                            "rounded-sm bg-destructive/8 px-1 text-2xs font-normal text-destructive-foreground",
                          )
                          .children(m(msg("Sign-in refused")))
                      : null,
                  ),
                route.address === null
                  ? null
                  : h.p.class("truncate text-2xs text-muted-foreground").children(
                      route.learned
                        ? `${route.address} · ${m(msg("found automatically"))}`
                        : route.address,
                      route.pairedDirectly === true
                        ? [
                            " · ",
                            Tooltip.Trigger(h, {
                              key: `paired-directly:${route.routeId}`,
                              label: m(
                                msg("Removed when you sign out of T3 Connect or switch accounts."),
                              ),
                              render: (trigger) =>
                                trigger(h.button.attr("type", "button")).children(
                                  m(msg("paired directly")),
                                ),
                            }),
                          ]
                        : null,
                    ),
                route.refused && route.address !== null
                  ? h.p
                      .class("text-2xs text-muted-foreground")
                      .children(
                        m(
                          msg(
                            "The host refused this device's sign-in. Pair this address again with Add route.",
                          ),
                        ),
                      )
                  : null,
              ),
              h.button
                .attr("type", "button")
                .attr(
                  "aria-label",
                  m(msg`Reorder ${{ route: routeLabel }}, position ${{ position: index + 1 }}`),
                )
                .class(
                  "flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing",
                )
                .draggable(
                  { [ROUTE_DRAG_TYPE]: route.routeId, [ROUTE_ORDER_DRAG_TYPE]: order.join("\n") },
                  { effectAllowed: "move" },
                )
                .on("keydown", ({ key }) =>
                  key === "ArrowUp"
                    ? move(index - 1)
                    : key === "ArrowDown"
                      ? move(index + 1)
                      : undefined,
                )
                .children(LucideIcon(h, GripVertical, { size: 14 })),
              route.directPairable === true
                ? Tooltip.Trigger(h, {
                    key: `pair-directly:${route.routeId}`,
                    label: m(
                      msg(
                        "Pair this address so it keeps working without T3 Connect. The host lists this device under Sharing & access.",
                      ),
                    ),
                    render: (trigger) =>
                      Button(h, {
                        size: "xs",
                        variant: "ghost-muted",
                        disabled: pairingRouteId !== null,
                        element: trigger(h.button),
                        onPress: actions.onPairDirectly(route.routeId),
                      })
                        .attr("aria-busy", pairingRouteId === route.routeId ? "true" : undefined)
                        .children(
                          pairingRouteId === route.routeId
                            ? m(msg("Pairing…"))
                            : m(msg("Pair directly")),
                        ),
                  })
                : null,
              route.removable
                ? Tooltip.Trigger(h, {
                    key: `remove-route:${route.routeId}`,
                    label: m(msg("Remove route")),
                    render: (trigger) =>
                      Button(h, {
                        size: "icon-xs",
                        variant: "ghost-muted",
                        element: trigger(h.button),
                        onPress: actions.onRemoveRoute(
                          route.routeId,
                          route.address === null
                            ? m(msg`Remove ${{ route: routeLabel }} route?`)
                            : m(
                                msg`Remove ${{ route: routeLabel }} route?
${{ address: route.address }}`,
                              ),
                        ),
                      })
                        .attr("aria-label", m(msg`Remove ${{ route: routeLabel }} route`))
                        .children(LucideIcon(h, X, { size: 12 })),
                  })
                : null,
            );
        }),
      ),
    h.div
      .class("-ml-1.5 pt-1")
      .children(
        Button(h, { size: "xs", variant: "ghost-muted", onPress: actions.onAddRoute }).children(
          LucideIcon(h, Plus, { size: 12 }),
          m(msg("Add route")),
        ),
      ),
  );

/** apps/web's SessionPermissions for a route: what this client's session there may do. */
const PermissionsPanel = <M>(
  h: Html.H<M>,
  env: EnvironmentEntry,
  grants: SessionGrantsResult | null | undefined,
  m: Messages,
) => {
  const connected = env.phase === "connected";
  const container = h.div.class("mt-2 border-t border-border/50");
  if (
    !connected ||
    grants === null ||
    grants === undefined ||
    grants.failed ||
    !grants.authenticated
  ) {
    // apps/web's sessionPermissionsUnavailableMessage.
    const text = !connected
      ? m(msg("Connect to this environment to view this session’s permissions."))
      : grants !== null && grants !== undefined && !grants.failed && !grants.authenticated
        ? m(msg("This environment did not accept your session. Reconnect to try again."))
        : grants?.failed
          ? m(msg("Could not verify your permissions. Retrying automatically."))
          : m(msg("Checking permissions…"));
    return container.children(h.p.class("py-3 text-xs text-muted-foreground").children(text));
  }
  return container.children(
    h.div.class("space-y-3 py-3 text-xs").children(
      h.p
        .class("text-muted-foreground")
        .children(
          m(
            msg(
              "These permissions apply to your active route. Other routes may have different permissions.",
            ),
          ),
        ),
      h.ul.class("grid gap-x-6 gap-y-2 sm:grid-cols-2").children(
        AUTH_SCOPE_OPTIONS.map(({ scope, title }) =>
          h.li
            .key(scope)
            .class("flex items-start justify-between gap-3")
            .children(
              h.span.children(m(title)),
              h.span
                .class("shrink-0 text-muted-foreground")
                .children(
                  grants.scopes.includes(scope)
                    ? m(msg({ context: "permission state" })`Allowed`)
                    : m(msg("Not granted")),
                ),
            ),
        ),
      ),
    ),
  );
};

/** apps/web's FoldedSettingsSection: a card whose header folds its rows away. */
export const FoldedSection = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly title: string;
    readonly summary: string;
    readonly open: boolean;
    readonly onToggle: M;
    readonly control?: View.Input<M>;
    readonly children: ReadonlyArray<View.Input<M>>;
  },
) =>
  h.section
    .attr("id", options.id)
    .attr("aria-label", options.title)
    .class("rounded-xl border border-border/60 bg-card/40 shadow-xs/5")
    .children(
      h.div.class("flex items-center gap-3 px-3 py-2.5 sm:px-4").children(
        h.button
          .attr("type", "button")
          .attr("aria-expanded", options.open ? "true" : "false")
          .class(
            "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )
          .on("click", () => options.onToggle)
          .children(
            Chevron(h, options.open),
            h.span.class("text-sm font-medium text-foreground").children(options.title),
            h.span
              .class("min-w-0 truncate text-xs text-muted-foreground")
              .children(options.summary),
          ),
        options.control ?? null,
      ),
      options.open
        ? h.div
            .class("border-t border-border/50 *:not-first:border-t *:not-first:border-border/50")
            .children(...options.children)
        : null,
    );

const LOAD_PREFERENCES = [
  { value: "100", label: msg("Prefer") },
  { value: "50", label: msg({ context: "load balancing preference" })`Normal` },
  { value: "25", label: msg("Less often") },
  { value: "0", label: msg("Manual only") },
] as const;

/** apps/web's loadPreferenceForWeight. */
type LoadPreference = (typeof LOAD_PREFERENCES)[number]["value"];

export const loadPreferenceForWeight = (weight: number | undefined): LoadPreference =>
  weight === undefined || weight === 50 ? "50" : weight === 0 ? "0" : weight < 50 ? "25" : "100";

const LOAD_SUMMARY = {
  "100": ({ environment }: { readonly environment: string }) => msg`${{ environment }} prefer`,
  "25": ({ environment }: { readonly environment: string }) => msg`${{ environment }} less often`,
  "0": ({ environment }: { readonly environment: string }) => msg`${{ environment }} manual only`,
} as const;

const MachineRow = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly kind: EnvironmentMachineKind;
    readonly label: string;
    readonly subtitle: string;
    readonly control: View.Input<M>;
  },
) =>
  h.div
    .key(options.key)
    .class("flex items-center gap-3 px-3 py-2.5 sm:px-4")
    .children(
      h.span
        .class(
          "flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/80",
        )
        .children(MachineIcon(h, options.kind)),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.p
            .class("truncate text-sm font-medium text-foreground")
            .attr("dir", textDirection(options.label))
            .children(options.label),
          h.p.class("truncate text-xs text-muted-foreground").children(options.subtitle),
        ),
      options.control,
    );

export interface BalancedMachine {
  readonly env: EnvironmentEntry;
  readonly kind: EnvironmentMachineKind;
}

/** apps/web's environmentTransportLabel, resolved. */
export const transportText = (env: EnvironmentEntry, m: Messages) =>
  env.transport === undefined
    ? (env.address ?? "")
    : env.transport.via
      ? m(msg`via ${{ route: m(env.transport.label) }}`)
      : m(env.transport.label);

/** apps/web's LoadBalancingSettings; it shows from two machines on. */
export const LoadBalancingSection = <M>(
  h: Html.H<M>,
  options: {
    readonly machines: ReadonlyArray<BalancedMachine>;
    readonly enabled: boolean;
    readonly weights: Readonly<Record<string, number>>;
    readonly open: boolean;
    readonly onToggleOpen: M;
    readonly onSetEnabled: (enabled: boolean) => M;
    readonly onPick: (environmentId: EnvironmentId, weight: number) => M;
    /** The machine whose preference menu is open. */
    readonly openPreference: string | null;
    readonly onOpenPreference: (environmentId: EnvironmentId | null) => M;
    /** False until the settings arrive; apps/web keeps the controls disabled meanwhile. */
    readonly loaded: boolean;
    readonly m: Messages;
  },
) => {
  const { m } = options;
  if (options.machines.length < 2) return null;
  const parts = options.machines.flatMap(({ env }) => {
    const preference = loadPreferenceForWeight(options.weights[env.environmentId]);
    return preference === "50" ? [] : [m(LOAD_SUMMARY[preference]({ environment: env.label }))];
  });
  return FoldedSection(h, {
    id: "load-balancing",
    title: m(msg("Load balancing")),
    summary: options.enabled
      ? parts.join(" · ")
      : m(msg({ context: "load balancing is turned off" })`Off`),
    open: options.open,
    onToggle: options.onToggleOpen,
    control: Switch(h, {
      checked: options.enabled,
      disabled: !options.loaded,
      label: m(msg("Automatically balance load")),
      onCheckedChange: options.onSetEnabled,
    }),
    children: [
      h.p
        .class("px-3 py-2.5 text-xs text-muted-foreground sm:px-4")
        .children(
          m(
            msg(
              "New threads in shared projects start on the machine with the most free CPU and memory, weighted by each machine's preference.",
            ),
          ),
        ),
      ...options.machines.map(({ env, kind }) =>
        MachineRow(h, {
          key: env.environmentId,
          kind,
          label: env.label,
          subtitle: transportText(env, m),
          control: Select.Root(h, {
            key: `load-preference:${env.environmentId}`,
            props: {
              open: options.openPreference === env.environmentId,
              items: LOAD_PREFERENCES.map((preference) => ({
                value: preference.value,
                label: m(preference.label),
              })),
              value: loadPreferenceForWeight(options.weights[env.environmentId]),
              disabled: !options.enabled || !options.loaded,
              alignItemWithTrigger: false,
            },
            onEmit: Select.events(h, {
              onOpen: () => options.onOpenPreference(env.environmentId),
              onClose: () => options.onOpenPreference(null),
              onPick: (value) => options.onPick(env.environmentId, Number(value)),
            }),
            view: (select) =>
              h.div.class("contents").children(
                Select.Trigger(h, select, { size: "sm", width: "w-32" }).attr(
                  "aria-label",
                  m(msg`${{ environment: env.label }} load preference`),
                ),
                Select.Content(h, select, {
                  children: LOAD_PREFERENCES.map((preference) =>
                    Select.Item(h, select, {
                      value: preference.value,
                      label: m(preference.label),
                    }).key(preference.value),
                  ),
                }),
              ),
          }),
        }),
      ),
    ],
  });
};

const ROUTING_OPTIONS = [
  { value: "off", label: msg({ context: "pull request routing permission" })`Off` },
  { value: "read", label: msg("Read PRs") },
  { value: "read-write", label: msg("Read and act") },
] as const;

const ROUTING_SUMMARY = {
  "read-write": ({ machines }: { readonly machines: string }) => msg`${{ machines }} read and act`,
  read: ({ machines }: { readonly machines: string }) => msg`${{ machines }} read PRs`,
} as const;

const isRoutingPermission = (value: string): value is PullRequestRoutingPermission =>
  value === "off" || value === "read" || value === "read-write";

/** apps/web's PullRequestRoutingSettings; it shows from two machines on. */
export const PullRequestSharingSection = <M>(
  h: Html.H<M>,
  options: {
    readonly machines: ReadonlyArray<BalancedMachine>;
    readonly permissions: Readonly<Record<string, PullRequestRoutingPermission>>;
    readonly open: boolean;
    readonly saving: boolean;
    readonly onToggleOpen: M;
    readonly onPick: (environmentId: EnvironmentId, permission: PullRequestRoutingPermission) => M;
    readonly m: Messages;
  },
) => {
  const { m } = options;
  if (options.machines.length < 2) return null;
  const permissionOf = (env: EnvironmentEntry) => options.permissions[env.environmentId] ?? "off";
  const groups = (["read-write", "read"] as const).flatMap((permission) => {
    const labels = options.machines
      .filter(({ env }) => permissionOf(env) === permission)
      .map(({ env }) => env.label);
    return labels.length === 0
      ? []
      : [m(ROUTING_SUMMARY[permission]({ machines: labels.join(", ") }))];
  });
  return FoldedSection(h, {
    id: "pull-request-routing",
    title: m(msg("Pull request sharing")),
    summary:
      groups.length === 0
        ? m(msg({ context: "pull request routing permission" })`Off`)
        : groups.join(" · "),
    open: options.open,
    onToggle: options.onToggleOpen,
    children: [
      h.p
        .class("px-3 py-2.5 text-xs text-muted-foreground sm:px-4")
        .children(
          m(
            msg(
              "Machines you trust here can read PR data through each other's source control access. Enable both machines. Read and act may use broader permissions than the machine that owns them. This applies only to this device.",
            ),
          ),
        ),
      ...options.machines.map(({ env, kind }) =>
        MachineRow(h, {
          key: env.environmentId,
          kind,
          label: env.label,
          subtitle: transportText(env, m),
          control: NativeSelect(h, {
            label: m(msg`${{ environment: env.label }} pull request routing`),
            value: permissionOf(env),
            disabled: options.saving || env.pullRequestRoutable === false,
            options: ROUTING_OPTIONS.map((option) => ({
              value: option.value,
              label: m(option.label),
            })),
            width: "w-32",
            onChange: (value) =>
              options.onPick(env.environmentId, isRoutingPermission(value) ? value : "off"),
          }),
        }),
      ),
    ],
  });
};

/** apps/web's "Pinned" and "Other environments" headings over the saved rows. */
export const savedHeading = <M>(h: Html.H<M>, key: string, label: string) =>
  h.div
    .key(key)
    .class("bg-muted/20 px-3 py-1.5 text-xs font-medium text-muted-foreground sm:px-4")
    .children(label);
