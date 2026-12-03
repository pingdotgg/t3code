import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  allowsPreviewTunnel,
  EnvironmentId,
  ENVIRONMENT_MACHINE_KINDS,
  EnvironmentMachineKind,
  isEnvironmentMachineKind,
  resolveEnvironmentMachineKind,
  ClientServerSettingsPatch,
} from "@t3tools/contracts";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { ChevronRight, Ellipsis, Plug, Plus, QrCode as QrCodeIcon } from "lucide";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";

import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { GetCloudLinkState } from "../cloud/t3ConnectCommands.ts";
import { accessMcpUrl, togglePairingScope } from "./connections/accessLogic.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as Environments from "../../services/Environments.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { AccessAction } from "./AgentsCommands.ts";
import { MACHINE_KIND_LABELS, MachineIcon } from "./AgentsMachineIcon.ts";
import {
  AgentsCreatedPairing,
  type AgentsAccess,
  type AgentsClientSession,
  type AgentsConnectDevice,
  type AgentsPairingLink,
  AgentsEnvironmentTag,
  AgentsAccessTag,
} from "../../domain/settings/AgentsModel.ts";
import { GetAgentsAccess } from "../../queries/settings/GetAgentsAccess.ts";
import { UseInAnotherAppDialog } from "./IntegrationsSettings.ts";
import {
  AGENTS_SCOPE_OPTIONS,
  READ_ONLY_SCOPES,
  STANDARD_SCOPES,
  TERMINAL_OPERATE_SCOPE,
} from "./AgentsScopes.ts";
import { formatElapsedDurationLabel, formatExpiresInLabel } from "../../lib/time.ts";
import {
  AgentsBanner,
  formatAccessTimestamp,
  MONO_SLOT,
  MonoText,
  StatusDot,
} from "./AgentsSettingsUi.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { T3ConnectAccessRows } from "./T3ConnectAccessRows.ts";
import { DesktopNetworkAccessRows } from "./DesktopNetworkAccessRows.ts";
import { DesktopWslRows } from "./DesktopWslRows.ts";
import { isElectron } from "../../lib/desktop.ts";
import {
  Button,
  Checkbox,
  Dialog,
  Input,
  LucideIcon,
  Menu,
  QrCode,
  Settings,
  Spinner,
  Switch,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsClipboardError } from "../../services/settings/AgentsDevicesApi.ts";

/** What the access page reads from the server config. */
const AccessEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  /** The saved address of a machine other than this page's own; null for the page's. */
  address: Schema.NullOr(Schema.String),
  /** The environment the page or, in the desktop app, the app itself runs. */
  primary: Schema.Boolean,
  label: Schema.String,
  machine: EnvironmentMachineKind,
  /** What the server detected, or null when it reports none ("server" is then the default). */
  detectedMachine: Schema.NullOr(EnvironmentMachineKind),
  serverVersion: Schema.String,
  authPolicy: Schema.String,
  directEndpointCount: Schema.Number,
  previewTunnelSetting: Schema.Boolean,
  previewTunnel: Schema.Boolean,
  previewTunnelManagedOff: Schema.Boolean,
  /** Null on servers without the setting. */
  requireConnectDeviceApproval: Schema.NullOr(Schema.Boolean),
});
type AccessEnvironment = typeof AccessEnvironment.Type;

/** A revoke held while approval for new T3 Connect devices is off, as apps/web's dialog asks. */
const PendingConnectRevoke = Schema.Struct({
  title: Schema.String,
  action: AccessAction,
  id: Schema.String,
  turnOnApproval: Schema.Boolean,
  busy: Schema.Boolean,
});

const PairingDraft = Schema.Struct({
  label: Schema.String,
  scopes: Schema.Array(Schema.String),
});

class RunAccessAction extends Command.Service<RunAccessAction>()(
  "settings/AccessSettings/RunAccessAction",
  {
    args: { action: AccessAction, id: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action, id }) => {
        switch (action) {
          case "revokePairingLink":
            return api.revokePairingLink(id).pipe(Effect.asVoid);
          case "revokeClientSession":
            return api.revokeClientSession(id).pipe(Effect.asVoid);
          case "revokeOtherClientSessions":
            return api.revokeOtherClientSessions.pipe(Effect.asVoid);
          case "revokeConnectDevice":
            return api.revokeConnectDevice(id).pipe(Effect.asVoid);
          case "approveConnectDevice":
            return api.approveConnectDevice(id).pipe(Effect.asVoid);
        }
      };
    }),
  );
}

/** Revokes every client but this one, succeeding with how many it revoked. */
class RevokeOtherClients extends Command.Service<RevokeOtherClients>()(
  "settings/AccessSettings/RevokeOtherClients",
  {
    success: Schema.Number,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.revokeOtherClientSessions;
    }),
  );
}

class CreatePairingLink extends Command.Service<CreatePairingLink>()(
  "settings/AccessSettings/CreatePairingLink",
  {
    args: { label: Schema.NullOr(Schema.String), scopes: Schema.Array(Schema.String) },
    success: AgentsCreatedPairing,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAccessTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ label, scopes }) =>
        api.createPairingLink({
          label,
          scopes: scopes as Parameters<typeof api.createPairingLink>[0]["scopes"],
        });
    }),
  );
}

class CopyAgentsText extends Command.Service<CopyAgentsText>()(
  "settings/AccessSettings/CopyAgentsText",
  {
    args: { text: Schema.String, label: Schema.String },
    success: Schema.Void,
    error: AgentsClipboardError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ text }) => api.copyText(text);
    }),
  );
}

class SaveServerSettings extends Command.Service<SaveServerSettings>()(
  "settings/AccessSettings/SaveServerSettings",
  {
    args: { patch: ClientServerSettingsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.saveServerSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

const AccessSettingsMessage = UiSchema.TaggedEnum({
  ReceivedEnvironment: { environment: AccessEnvironment },
  ToggledPermissions: {},
  RequestedOpenMachineMenu: {},
  RequestedCloseMachineMenu: {},
  RequestedOpenIconMenu: {},
  RequestedCloseIconMenu: {},
  PickedMachineIcon: { kind: EnvironmentMachineKind },
  ToggledPreviewTunnel: { enabled: Schema.Boolean },
  CompletedSaveSettings: { error: Schema.NullOr(Schema.String) },
  ToggledClients: {},
  Ticked: { nowMs: Schema.Number },
  PressedUseInAnotherApp: {},
  ClosedUseInAnotherApp: {},
  PressedCreateLink: {},
  RequestedCloseCreateDialog: {},
  ChangedPairingLabel: { value: Schema.String },
  ToggledPairingScope: { scope: Schema.String, checked: Schema.Boolean },
  PressedReadOnlyPreset: {},
  PressedStandardPreset: {},
  PressedSubmitPairing: {},
  CompletedCreatePairing: {
    created: Schema.NullOr(AgentsCreatedPairing),
    error: Schema.NullOr(Schema.String),
  },
  ToggledShare: { id: Schema.String },
  PressedCopy: { text: Schema.String, label: Schema.Literals(["link", "code"]) },
  PressedCopyMcpUrl: { url: Schema.String },
  CompletedCopyMcpUrl: { url: Schema.String, failed: Schema.Boolean },
  CompletedRevokeOthers: {
    revoked: Schema.NullOr(Schema.Number),
    error: Schema.NullOr(Schema.String),
  },
  CompletedCopy: { label: Schema.Literals(["link", "code"]), error: Schema.NullOr(Schema.String) },
  PressedRevoke: { action: AccessAction, id: Schema.String, title: Schema.NullOr(Schema.String) },
  PressedApproveDevice: { id: Schema.String },
  ToggledTurnOnApproval: { checked: Schema.Boolean },
  PressedConfirmConnectRevoke: {},
  RequestedCloseConnectRevoke: {},
  CompletedRequireApproval: { error: Schema.NullOr(Schema.String) },
  CompletedAccessAction: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
type Msg = typeof AccessSettingsMessage.Type;
type H = Html.H<Msg>;

// apps/web/src/components/settings/itemRows.ts.
const ITEM_ROW = "first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4";
const ITEM_ROW_INNER = "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between";

/** The app's origin, except in the desktop app, whose page origin is its own protocol. */
const pairingBase = (environment: AccessEnvironment | null) =>
  isElectron && environment?.primary === true && environment.address !== null
    ? new URL(environment.address).origin
    : typeof window === "undefined"
      ? ""
      : window.location.origin;

const pairingUrl = (base: string, credential: string) =>
  `${base}/pair#token=${encodeURIComponent(credential)}`;

const pageOrigin = () => (typeof window === "undefined" ? "" : `${window.location.origin}/`);

/** apps/web's displayUrl: the address as `URL` prints it, so an origin keeps its trailing slash. */
const displayUrl = (address: string) => URL.parse(address)?.toString() ?? address;

const mcpUrlDescription = (
  mcp: { readonly url: string; readonly tunnel: boolean },
  linkState: EnvironmentCloudLinkStateResult | null,
  m: Messages,
) => {
  const url = mcp.url;
  const reachability = mcp.tunnel ? linkState?.reachability : undefined;
  return reachability?.status === "reachable"
    ? m(msg`Tunnel connected. Give this URL to a hosted agent, such as ChatGPT: ${{ url }}`)
    : reachability?.status === "unreachable"
      ? m(
          msg`T3 Connect is unreachable right now, so a hosted agent can use this URL after the tunnel recovers: ${{ url }}`,
        )
      : mcp.tunnel
        ? m(msg`Give this URL to a hosted agent, such as ChatGPT: ${{ url }}`)
        : isLocalLoopbackHost(new URL(url).hostname)
          ? m(msg`Give this URL to an agent running on this machine: ${{ url }}`)
          : m(msg`Give this URL to an agent that can reach this environment: ${{ url }}`);
};

/** apps/web's AccessScopeSummary: the scope count, listing the scopes on hover. */
const ScopeSummary = (
  h: H,
  key: string,
  scopes: ReadonlyArray<string>,
  label: string,
  m: Messages,
) => {
  const count = m(
    msg`${plural({ count: scopes.length }, { one: gtPart`${{ count: scopes.length }} scope`, other: gtPart`${{ count: scopes.length }} scopes` })}`,
  );
  return Tooltip.Trigger(h, {
    key,
    side: "top",
    align: "start",
    popupClass: "w-max max-w-80 whitespace-normal",
    label: h.div.children(
      h.p.class("mb-1 font-medium").children(m(msg("Granted scopes"))),
      h.div
        .class("flex flex-col gap-0.5")
        .children(
          scopes.map((scope) =>
            h.code.key(scope).class("font-mono text-foreground/85").children(scope),
          ),
        ),
    ),
    render: (trigger) =>
      trigger(h.button)
        .attr("type", "button")
        .attr("aria-label", m(msg`${{ label }}: show ${{ scopes: count }}`))
        .class(
          "cursor-help underline decoration-border underline-offset-2 outline-hidden hover:text-foreground focus-visible:text-foreground",
        )
        .children(count),
  });
};

const networkDescription = (environment: AccessEnvironment, m: Messages) => {
  const accessible =
    environment.authPolicy === "remote-reachable" ||
    (environment.authPolicy === "loopback-browser" && environment.directEndpointCount > 0);
  return accessible
    ? m(
        msg(
          "Remote access is already configured. Change network exposure where the server starts.",
        ),
      )
    : environment.authPolicy === "loopback-browser"
      ? m(
          msg(
            "Only this machine can connect. Restart with a non-loopback host for remote pairing.",
          ),
        )
      : m(msg("Network exposure information is unavailable."));
};

const MachineMenuState = Schema.Literals(["closed", "root", "icon"]);
type MachineMenu = typeof MachineMenuState.Type;

/** apps/web's "More actions for this machine" menu with its EnvironmentIconMenu submenu. */
const MachineMenu = (h: H, environment: AccessEnvironment, open: MachineMenu, m: Messages) =>
  Menu.Root(h, {
    key: "machine-menu",
    props: {
      open: open !== "closed",
      items: [{ value: "icon", label: m(msg("Icon")) }],
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => AccessSettingsMessage.RequestedOpenMachineMenu(),
      onClose: () => AccessSettingsMessage.RequestedCloseMachineMenu(),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", m(msg("More actions for this machine")))
          .children(LucideIcon(h, Ellipsis, { size: 14 })),
        Menu.Popup(h, menu).children(
          Menu.Root(h, {
            key: "machine-icon-menu",
            props: {
              open: open === "icon",
              items: ENVIRONMENT_MACHINE_KINDS.map((kind) => ({
                value: kind,
                label: m(MACHINE_KIND_LABELS[kind]),
                checked: kind === environment.machine,
              })),
              parentItem: "icon",
            },
            onEmit: Menu.events(h, {
              onOpen: () => AccessSettingsMessage.RequestedOpenIconMenu(),
              onClose: () => AccessSettingsMessage.RequestedCloseIconMenu(),
              onPick: (value) =>
                isEnvironmentMachineKind(value)
                  ? AccessSettingsMessage.PickedMachineIcon({ kind: value })
                  : undefined,
            }),
            view: (submenu) =>
              h.div.class("contents").children(
                Menu.SubmenuTrigger(h, menu, submenu, {
                  value: "icon",
                  onOpen: AccessSettingsMessage.RequestedOpenIconMenu(),
                }).children(
                  MachineIcon(h, environment.machine),
                  m(msg("Icon")),
                  Menu.SubmenuChevron(h),
                ),
                Menu.Popup(h, submenu).children(
                  submenu.radioGroup(h.div).children(
                    ENVIRONMENT_MACHINE_KINDS.map((kind) =>
                      Menu.RadioItem(h, submenu, { value: kind, closeOnClick: true })
                        .key(kind)
                        .children(
                          h.span.class("col-start-2 flex min-w-0 items-center gap-2").children(
                            MachineIcon(h, kind, 14),
                            h.span
                              .class("min-w-0 flex-1 truncate")
                              .children(m(MACHINE_KIND_LABELS[kind])),
                            kind === (environment.detectedMachine ?? "server")
                              ? h.span.class("shrink-0 text-xs text-muted-foreground").children(
                                  environment.detectedMachine === null
                                    ? m(
                                        msg({
                                          context: "machine kind used when none is detected",
                                        })`default`,
                                      )
                                    : m(
                                        msg({
                                          context: "machine kind detected automatically",
                                        })`detected`,
                                      ),
                                )
                              : null,
                          ),
                        ),
                    ),
                  ),
                ),
              ),
          }),
        ),
      ),
  });

const EnvironmentSection = (
  h: H,
  environment: AccessEnvironment,
  access: AgentsAccess | null,
  permissionsOpen: boolean,
  machineMenu: MachineMenu,
  linkState: EnvironmentCloudLinkStateResult | null,
  m: Messages,
) => {
  const address = environment.address ?? pageOrigin();
  // apps/web shows the version, exposure and MCP rows only for the backend this app runs.
  const mcp = environment.primary ? accessMcpUrl(address, linkState) : null;
  const accessible =
    environment.authPolicy === "remote-reachable" ||
    (environment.authPolicy === "loopback-browser" && environment.directEndpointCount > 0);
  const current = access?.clientSessions.find((session) => session.current) ?? null;
  return Settings.Section(h, {
    id: "connections-environment",
    title: environment.label,
    icon: MachineIcon(h, environment.machine),
    headerAction: MachineMenu(h, environment, machineMenu, m),
    children: [
      environment.primary
        ? Settings.Row(h, {
            title: m(msg("Version")),
            description: `${environment.serverVersion} · ${displayUrl(address)}`,
            control: h.span.class("text-xs text-muted-foreground").children(m(msg("Up to date"))),
          })
        : null,
      // The desktop app controls the exposure of the backend it hosts, the page's own.
      !environment.primary
        ? null
        : isElectron
          ? DesktopNetworkAccessRows(h, {})
          : Settings.Row(h, {
              title: m(msg("Network access")),
              description: networkDescription(environment, m),
              control:
                environment.authPolicy === "remote-reachable" ||
                environment.authPolicy === "loopback-browser"
                  ? h.span
                      .class("inline-flex")
                      .attr(
                        "title",
                        m(
                          msg(
                            "Network exposure changes restart the backend and must be controlled where the server process is launched.",
                          ),
                        ),
                      )
                      .children(
                        Switch(h, {
                          checked: accessible,
                          disabled: true,
                          label: m(msg("Enable network access")),
                        }),
                      )
                  : undefined,
            }),
      isElectron && environment.primary ? DesktopWslRows(h, {}) : null,
      hasCloudPublicConfig()
        ? T3ConnectAccessRows(h, {
            props: {
              environmentId: environment.environmentId,
              requireConnectDeviceApproval: environment.requireConnectDeviceApproval,
            },
          })
        : null,
      mcp === null
        ? null
        : Settings.Row(h, {
            title: m(msg("MCP URL")),
            description: mcpUrlDescription(mcp, linkState, m),
            control: Button(h, {
              size: "sm",
              variant: "outline",
              onPress: AccessSettingsMessage.PressedCopyMcpUrl({ url: mcp.url }),
            }).children(m(msg("Copy"))),
          }),
      environment.previewTunnelSetting
        ? Settings.Row(h, {
            title: m(msg("Preview tunnel")),
            description: m(
              msg(
                "Lets other devices open this machine's local servers: browser tabs loaded on the device, Open on this device, and port forwarding. Off: browser tabs stream from this machine.",
              ),
            ),
            control: Switch(h, {
              checked: environment.previewTunnel,
              disabled: environment.previewTunnelManagedOff,
              label: m(msg("Allow the preview tunnel")),
              onToggle: AccessSettingsMessage.ToggledPreviewTunnel({
                enabled: !environment.previewTunnel,
              }),
            }),
          })
        : null,
      h.div.class("px-3 sm:px-4").children(
        h.button
          .attr("type", "button")
          .attr("aria-expanded", permissionsOpen ? "true" : "false")
          .class(
            "flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-md text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          )
          .on("click", AccessSettingsMessage.ToggledPermissions())
          .children(
            m(msg("Permissions")),
            LucideIcon(h, ChevronRight, { size: 12 }).attr(
              "class",
              permissionsOpen ? "text-muted-foreground rotate-90" : "text-muted-foreground",
            ),
          ),
        permissionsOpen
          ? current === null
            ? h.p
                .class("py-3 text-xs text-muted-foreground")
                .children(m(msg("Checking permissions…")))
            : h.div.class("space-y-3 py-3 text-xs").children(
                h.p
                  .class("text-muted-foreground")
                  .children(m(msg("These permissions apply to this client’s current connection."))),
                h.ul.class("grid gap-x-6 gap-y-2 sm:grid-cols-2").children(
                  AGENTS_SCOPE_OPTIONS.map((option) =>
                    h.li
                      .key(option.scope)
                      .class("flex items-start justify-between gap-3")
                      .children(
                        h.span.children(m(option.title)),
                        h.span
                          .class("shrink-0 text-muted-foreground")
                          .children(
                            current.scopes.includes(option.scope)
                              ? m(msg({ context: "permission state" })`Allowed`)
                              : m(msg("Not granted")),
                          ),
                      ),
                  ),
                ),
              )
          : null,
      ),
    ],
  });
};

const PairingLinkRow = (
  h: H,
  base: string,
  link: AgentsPairingLink,
  credential: string | null,
  shareOpen: boolean,
  copied: string | null,
  revoking: string | null,
  nowMs: number,
  m: Messages,
) => {
  const url = credential === null ? null : pairingUrl(base, credential);
  const name = link.label ?? m(msg("Pairing link"));
  return h.div
    .key(`link:${link.id}`)
    .class(ITEM_ROW)
    .children(
      h.div.class(ITEM_ROW_INNER).children(
        h.div
          .class("min-w-0 flex-1 space-y-1")
          .children(
            h.div
              .class("flex min-h-5 items-center gap-1.5")
              .children(
                StatusDot(
                  h,
                  `status:${link.id}`,
                  "bg-warning",
                  m(msg`Link created at ${{ time: formatAccessTimestamp(link.createdAt) }}`),
                ),
                h.h3.class("text-sm font-medium text-foreground").children(name),
              ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                h.span
                  .attr("title", formatAccessTimestamp(link.expiresAt))
                  .children(formatExpiresInLabel(link.expiresAt, nowMs, m)),
                h.span.attr("aria-hidden", "true").children(" · "),
                ScopeSummary(h, `scopes:${link.id}`, link.scopes, m(msg("Pairing link scopes")), m),
              ),
            credential === null
              ? h.p
                  .class("text-2xs text-muted-foreground/70")
                  .children(m(msg("Create a new link to share from this client.")))
              : null,
          ),
        h.div.class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end").children(
          url
            ? Button(h, {
                size: "xs",
                variant: "outline",
                onPress: AccessSettingsMessage.ToggledShare({ id: link.id }),
              })
                .attr("aria-expanded", shareOpen ? "true" : "false")
                .children(LucideIcon(h, QrCodeIcon, { size: 14 }), m(msg("Share")))
            : null,
          Button(h, {
            size: "xs",
            variant: "destructive-outline",
            disabled: revoking === link.id,
            onPress: AccessSettingsMessage.PressedRevoke({
              action: "revokePairingLink",
              id: link.id,
              title: null,
            }),
          })
            .attr("aria-label", m(msg`Revoke ${{ name }}`))
            .children(revoking === link.id ? m(msg("Revoking…")) : m(msg("Revoke"))),
        ),
      ),
      shareOpen && url && credential
        ? h.div
            .class(
              "mt-3 flex flex-col gap-4 border-t border-border/50 pt-3 sm:flex-row sm:items-start sm:justify-between",
            )
            .children(
              h.div.class("min-w-0 flex-1 space-y-3").children(
                h.div
                  .class(
                    "flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5",
                  )
                  .children(
                    h.code
                      .attr("title", url)
                      .class("min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground")
                      .children(url),
                    Button(h, {
                      size: "xs",
                      variant: "ghost",
                      onPress: AccessSettingsMessage.PressedCopy({ text: url, label: "link" }),
                    })
                      .class("shrink-0")
                      .children(copied === "link" ? m(msg("Copied")) : m(msg("Copy link"))),
                  ),
                Button(h, {
                  size: "xs",
                  variant: "ghost",
                  onPress: AccessSettingsMessage.PressedCopy({ text: credential, label: "code" }),
                }).children(copied === "code" ? m(msg("Copied")) : m(msg("Copy code only"))),
              ),
              h.div
                .class("w-fit shrink-0 self-center rounded-xl bg-white p-3 sm:self-start")
                .children(
                  QrCode(h, {
                    value: url,
                    size: 168,
                    level: "M",
                    marginSize: 1,
                    title: m(msg("Pairing link. Scan to open on another device")),
                  }),
                ),
            )
        : null,
    );
};

const ClientRow = (
  h: H,
  session: AgentsClientSession,
  revoking: string | null,
  nowMs: number,
  m: Messages,
) => {
  const live = session.current || session.connected;
  const status = live
    ? session.lastConnectedAt
      ? m(
          msg`Connected for ${{ duration: formatElapsedDurationLabel(session.lastConnectedAt, nowMs, m) }}`,
        )
      : m(msg("Connected"))
    : session.lastConnectedAt
      ? m(msg`Last connected at ${{ time: formatAccessTimestamp(session.lastConnectedAt) }}`)
      : m(msg("Not connected yet."));
  const info = session.deviceInfo ?? (session.detail ? [session.detail] : []);
  return h.div
    .key(`session:${session.sessionId}`)
    .class(ITEM_ROW)
    .children(
      h.div.class(ITEM_ROW_INNER).children(
        h.div
          .class("min-w-0 flex-1 space-y-1")
          .children(
            h.div
              .class("flex min-h-5 items-center gap-1.5")
              .children(
                StatusDot(
                  h,
                  `status:${session.sessionId}`,
                  live ? "bg-success" : "bg-muted-foreground/30",
                  status,
                ),
                h.h3.class("text-sm font-medium text-foreground").children(session.label),
                session.current
                  ? h.span
                      .class(
                        "rounded-md border border-border/50 bg-muted/50 px-1 py-0.5 text-3xs text-muted-foreground/80",
                      )
                      .children(m(msg("This device")))
                  : null,
              ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                info.length > 0
                  ? [info.join(" · "), h.span.attr("aria-hidden", "true").children(" · ")]
                  : null,
                ScopeSummary(
                  h,
                  `scopes:${session.sessionId}`,
                  session.scopes,
                  m(msg("Client scopes")),
                  m,
                ),
              ),
          ),
        h.div.class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end").children(
          session.current
            ? null
            : Button(h, {
                size: "xs",
                variant: "destructive-outline",
                disabled: revoking === session.sessionId,
                onPress: AccessSettingsMessage.PressedRevoke({
                  action: "revokeClientSession",
                  id: session.sessionId,
                  title: session.cloudConnect ? m(msg`Revoke ${{ name: session.label }}?`) : null,
                }),
              })
                .attr("aria-label", m(msg`Revoke ${{ name: session.label }}`))
                .children(revoking === session.sessionId ? m(msg("Revoking…")) : m(msg("Revoke"))),
        ),
      ),
    );
};

const ConnectDevicesSection = (
  h: H,
  requests: ReadonlyArray<AgentsPairingLink>,
  devices: ReadonlyArray<AgentsConnectDevice>,
  busy: string | null,
  m: Messages,
) =>
  Settings.Section(h, {
    id: "connect-devices",
    title: m(msg("T3 Connect devices")),
    children: [
      ...requests.map((request) =>
        h.div
          .key(`request:${request.id}`)
          .class(ITEM_ROW)
          .children(
            h.div.class(ITEM_ROW_INNER).children(
              h.div
                .class("min-w-0 flex-1 space-y-1")
                .children(
                  h.p
                    .class("text-sm font-medium text-foreground")
                    .children(
                      MonoText(
                        h,
                        m(msg`Waiting for approval · ${{ code: MONO_SLOT }}`),
                        request.connectRequest?.verificationCode ?? "",
                      ),
                    ),
                  h.p
                    .class("text-xs text-muted-foreground")
                    .children(
                      m(
                        msg`${{ client: request.connectRequest?.client ?? m(msg("Unknown device")) }}. Approve only if the device in front of you shows this code.`,
                      ),
                    ),
                ),
              h.div
                .class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end")
                .children(
                  Button(h, {
                    size: "xs",
                    variant: "destructive-outline",
                    disabled: busy === request.id,
                    onPress: AccessSettingsMessage.PressedRevoke({
                      action: "revokePairingLink",
                      id: request.id,
                      title: null,
                    }),
                  }).children(m(msg("Deny"))),
                  Button(h, {
                    size: "xs",
                    disabled: busy === request.id,
                    onPress: AccessSettingsMessage.PressedApproveDevice({ id: request.id }),
                  }).children(busy === request.id ? m(msg("Saving…")) : m(msg("Approve"))),
                ),
            ),
          ),
      ),
      ...devices.map((device) =>
        h.div
          .key(`device:${device.proofKeyThumbprint}`)
          .class(ITEM_ROW)
          .children(
            h.div.class(ITEM_ROW_INNER).children(
              h.div
                .class("min-w-0 flex-1 space-y-1")
                .children(
                  h.p
                    .class("text-sm font-medium text-foreground")
                    .children(device.client ?? m(msg("Unknown device"))),
                  h.p
                    .class("text-xs text-muted-foreground")
                    .children(
                      h.span.class("font-mono tabular-nums").children(device.verificationCode),
                      h.span.attr("aria-hidden", "true").children(" · "),
                      m(msg`Trusted since ${{ time: formatAccessTimestamp(device.approvedAt) }}`),
                    ),
                ),
              h.div
                .class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end")
                .children(
                  Button(h, {
                    size: "xs",
                    variant: "destructive-outline",
                    disabled: busy === device.proofKeyThumbprint,
                    onPress: AccessSettingsMessage.PressedRevoke({
                      action: "revokeConnectDevice",
                      id: device.proofKeyThumbprint,
                      title: m(msg`Revoke ${{ name: device.name ?? m(msg("this device")) }}?`),
                    }),
                  }).children(
                    busy === device.proofKeyThumbprint ? m(msg("Revoking…")) : m(msg("Revoke")),
                  ),
                ),
            ),
          ),
      ),
    ],
  });

const ConnectRevokeDialog = (h: H, pending: typeof PendingConnectRevoke.Type, m: Messages) =>
  Dialog.AlertRoot(h, {
    key: "connect-revoke",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => AccessSettingsMessage.RequestedCloseConnectRevoke(),
    }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(pending.title),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Approval for new devices is off, so a revoked device signed in to your T3 Connect account can connect again on its own.",
                ),
              ),
            ),
            h.label.class("mt-2 flex cursor-pointer items-start gap-3").children(
              h.span.class("mt-0.5 flex").children(
                Checkbox(h, {
                  key: "turn-on-approval",
                  checked: pending.turnOnApproval,
                  disabled: pending.busy,
                  label: m(msg("Require approval for new devices")),
                  onCheckedChange: (checked) =>
                    AccessSettingsMessage.ToggledTurnOnApproval({ checked }),
                }),
              ),
              h.span
                .class("min-w-0")
                .children(
                  h.span
                    .class("block text-sm font-medium text-foreground")
                    .children(m(msg("Require approval for new devices"))),
                  h.span
                    .class("block text-xs text-muted-foreground")
                    .children(
                      m(msg("The device has to be approved here before it can connect again.")),
                    ),
                ),
            ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              disabled: pending.busy,
              onPress: AccessSettingsMessage.RequestedCloseConnectRevoke(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              variant: "destructive",
              disabled: pending.busy,
              onPress: AccessSettingsMessage.PressedConfirmConnectRevoke(),
            }).children(pending.busy ? Spinner(h, { resolve: m }) : null, m(msg("Revoke"))),
          ),
        ],
      }),
  });

const summarize = (
  sessions: ReadonlyArray<AgentsClientSession>,
  links: ReadonlyArray<AgentsPairingLink>,
  m: Messages,
) =>
  [
    m(
      msg`${plural({ count: sessions.length }, { one: gtPart`${{ count: sessions.length }} client`, other: gtPart`${{ count: sessions.length }} clients` })}`,
    ),
    links.length > 0
      ? m(
          msg`${plural({ count: links.length }, { one: gtPart`${{ count: links.length }} pairing link`, other: gtPart`${{ count: links.length }} pairing links` })}`,
        )
      : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");

const CreateDialog = (h: H, draft: typeof PairingDraft.Type, creating: boolean, m: Messages) =>
  Dialog.Root(h, {
    key: "create-pairing-link",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => AccessSettingsMessage.RequestedCloseCreateDialog() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Create pairing link"))),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Generate a one-time link that another device can use to pair with this backend as an authorized client.",
                ),
              ),
            ),
          ),
          Dialog.Panel(h).children(
            h.label.class("block").children(
              h.span
                .class("mb-1.5 block text-xs font-medium text-foreground")
                .children(m(msg("Client label (optional)"))),
              Input(h, {
                value: draft.label,
                disabled: creating,
                onUpdate: (value) => AccessSettingsMessage.ChangedPairingLabel({ value }),
              })
                .attr("placeholder", m(msg("e.g. Living room iPad")))
                .attr("autofocus", "")
                .on("keydown", ({ key, composing }) =>
                  key === "Enter" && !composing
                    ? AccessSettingsMessage.PressedSubmitPairing()
                    : undefined,
                ),
            ),
            h.section.class("space-y-3").children(
              h.div.class("flex items-center justify-between gap-3").children(
                h.div.children(
                  h.h3.class("text-xs font-medium text-foreground").children(m(msg("Permissions"))),
                  h.p
                    .class("text-xs text-muted-foreground")
                    .children(m(msg("Limit what the paired client can do."))),
                ),
                h.div.class("flex gap-1").children(
                  Button(h, {
                    size: "xs",
                    variant: "outline",
                    disabled: creating,
                    onPress: AccessSettingsMessage.PressedReadOnlyPreset(),
                  }).children(m(msg("Read only"))),
                  Button(h, {
                    size: "xs",
                    variant: "outline",
                    disabled: creating,
                    onPress: AccessSettingsMessage.PressedStandardPreset(),
                  }).children(m(msg({ context: "standard permission preset" })`Standard`)),
                ),
              ),
              h.div
                .class("divide-y divide-border/60 rounded-lg border border-input bg-muted/25")
                .children(
                  AGENTS_SCOPE_OPTIONS.map((option) => {
                    const checked = draft.scopes.includes(option.scope);
                    return h.label
                      .key(option.scope)
                      .class(
                        "flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors hover:bg-muted/40",
                      )
                      .children(
                        h.span.class("mt-0.5 flex").children(
                          Checkbox(h, {
                            key: option.scope,
                            checked,
                            label: m(option.title),
                            disabled: creating,
                            onCheckedChange: (next) =>
                              AccessSettingsMessage.ToggledPairingScope({
                                scope: option.scope,
                                checked: next,
                              }),
                          }),
                        ),
                        h.span
                          .class("min-w-0")
                          .children(
                            h.span
                              .class("block text-xs font-medium text-foreground")
                              .children(m(option.title)),
                            h.span
                              .class("block text-xs leading-snug text-muted-foreground")
                              .children(m(option.description)),
                            checked && option.scope === TERMINAL_OPERATE_SCOPE
                              ? h.span
                                  .class("block text-xs text-warning")
                                  .children(
                                    m(
                                      msg(
                                        "Terminal commands can read or change files within the server account’s permissions.",
                                      ),
                                    ),
                                  )
                              : null,
                          ),
                      );
                  }),
                ),
              draft.scopes.length === 0
                ? h.p
                    .class("text-xs text-destructive")
                    .children(m(msg("Select at least one permission.")))
                : draft.scopes.includes("access:write")
                  ? h.p
                      .class("text-xs text-warning")
                      .children(
                        m(msg("This client can create or revoke access for other devices.")),
                      )
                  : null,
            ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "outline",
              disabled: creating,
              onPress: AccessSettingsMessage.RequestedCloseCreateDialog(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: creating || draft.scopes.length === 0,
              onPress: AccessSettingsMessage.PressedSubmitPairing(),
            }).children(creating ? m(msg("Creating…")) : m(msg("Create link"))),
          ),
        ],
      }),
  });

const AuthorizedClients = (
  h: H,
  access: AsyncResult.AsyncResult<AgentsAccess, SettingsAgentsApi.SettingsAgentsError>,
  model: typeof AccessSettingsModel.Type,
  m: Messages,
) => {
  const value = AsyncResult.isSuccess(access) ? access.value : null;
  // apps/web drops expired links and lists the newest first.
  const links = (
    value?.pairingLinks.filter(
      (link) => link.connectRequest === undefined && Date.parse(link.expiresAt) > model.nowMs,
    ) ?? []
  ).toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  const credentialFor = (id: string) =>
    model.created?.id === id ? model.created.credential : null;
  const newest =
    value === null || model.created === null
      ? null
      : (links.find((link) => link.id === model.created!.id) ?? null);
  const sessions =
    value === null
      ? []
      : value.clientSessions.toSorted(
          (left, right) =>
            Number(right.current) - Number(left.current) ||
            Number(right.connected) - Number(left.connected) ||
            Date.parse(right.issuedAt) - Date.parse(left.issuedAt),
        );
  const linkRow = (link: AgentsPairingLink) =>
    PairingLinkRow(
      h,
      pairingBase(model.environment),
      link,
      credentialFor(link.id),
      model.sharing === link.id,
      model.copied,
      model.revoking,
      model.nowMs,
      m,
    );
  return h.section
    .attr("id", "authorized-clients")
    .class("outline-none")
    .children(
      h.div
        .class(
          "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5",
        )
        .children(
          h.div.class("flex flex-wrap items-center gap-x-4 px-3 sm:px-4").children(
            h.button
              .attr("type", "button")
              .attr("aria-expanded", model.clientsOpen ? "true" : "false")
              .class(
                "flex min-h-11 min-w-0 flex-1 basis-40 cursor-pointer items-center gap-2 rounded-md py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              )
              .on("click", AccessSettingsMessage.ToggledClients())
              .children(
                LucideIcon(h, ChevronRight, { size: 16 }).attr(
                  "class",
                  model.clientsOpen
                    ? "shrink-0 text-muted-foreground transition-transform duration-150 rotate-90"
                    : "shrink-0 text-muted-foreground transition-transform duration-150",
                ),
                h.span.class("shrink-0 text-sm font-medium").children(m(msg("Authorized clients"))),
                value
                  ? h.span
                      .class("min-w-0 truncate text-xs text-muted-foreground")
                      .children(summarize(value.clientSessions, links, m))
                  : null,
              ),
            h.div.class("ms-auto flex max-w-full items-center py-1.5").children(
              h.div.class("flex flex-wrap items-center justify-end gap-2").children(
                Button(h, {
                  variant: "outline",
                  size: "xs",
                  onPress: AccessSettingsMessage.PressedUseInAnotherApp(),
                }).children(
                  LucideIcon(h, Plug, { size: 12 }).attr("class", "size-3 shrink-0"),
                  m(msg("Use in another app (MCP)")),
                ),
                Button(h, {
                  size: "xs",
                  variant: "destructive-outline",
                  disabled:
                    model.revoking !== null ||
                    (value !== null && !value.clientSessions.some((session) => !session.current)),
                  onPress: AccessSettingsMessage.PressedRevoke({
                    action: "revokeOtherClientSessions",
                    id: "",
                    title:
                      value !== null &&
                      (value.connectDevices.length > 0 ||
                        value.clientSessions.some(
                          (session) => !session.current && session.cloudConnect === true,
                        ))
                        ? m(msg("Revoke all other clients?"))
                        : null,
                  }),
                }).children(
                  model.revoking === "revokeOtherClientSessions"
                    ? m(msg("Revoking…"))
                    : m(msg("Revoke others")),
                ),
                Button(h, {
                  size: "xs",
                  variant: "default",
                  onPress: AccessSettingsMessage.PressedCreateLink(),
                }).children(
                  LucideIcon(h, Plus, { size: 12 }).attr("class", "size-3 shrink-0"),
                  m(msg("Create link")),
                ),
              ),
            ),
          ),
          !model.clientsOpen && newest
            ? h.div.class("border-t border-border/50").children(linkRow(newest))
            : null,
          model.clientsOpen
            ? h.div
                .class(
                  "max-h-[22.5rem] overflow-y-auto border-t border-border/50 [&>*:not(:first-child)]:border-t [&>*:not(:first-child)]:border-border/50",
                )
                .children(
                  AsyncResult.match(access, {
                    onInitial: () => [
                      Settings.SkeletonRows(h, {
                        label: m(msg("Loading access…")),
                        controls: ["button", "button"],
                      }),
                    ],
                    onFailure: () => [
                      h.p
                        .class("px-4 py-3 text-xs text-muted-foreground")
                        .children(
                          m(
                            msg(
                              "This connection can create access links but cannot view authorized clients.",
                            ),
                          ),
                        ),
                    ],
                    onSuccess: () =>
                      links.length === 0 && sessions.length === 0
                        ? [
                            h.div
                              .class(ITEM_ROW)
                              .children(
                                h.p
                                  .class("text-xs text-muted-foreground/60")
                                  .children(m(msg("No pairing links or client sessions."))),
                              ),
                          ]
                        : [
                            ...links.map(linkRow),
                            ...sessions.map((session) =>
                              ClientRow(h, session, model.revoking, model.nowMs, m),
                            ),
                          ],
                  }),
                )
            : null,
        ),
    );
};

const accessAction = (action: typeof AccessAction.Type, id: string) =>
  action === "revokeOtherClientSessions"
    ? RevokeOtherClients.make({}).pipe(
        Command.match({
          onSuccess: (revoked) =>
            AccessSettingsMessage.CompletedRevokeOthers({ revoked, error: null }),
          onFailure: (error) =>
            AccessSettingsMessage.CompletedRevokeOthers({
              revoked: null,
              error: SettingsAgentsApi.settingsAgentsErrorText(error),
            }),
        }),
      )
    : RunAccessAction.make({ action, id }).pipe(
        agentsResult((error) => AccessSettingsMessage.CompletedAccessAction({ error })),
      );

/** What `revoking` holds while an action runs: its target, or the action when it has none. */
const revokingKey = (action: typeof AccessAction.Type, id: string) => (id === "" ? action : id);

const connectDevicesSection = (h: H, access: AgentsAccess, busy: string | null, m: Messages) => {
  const requests = access.pairingLinks.filter((link) => link.connectRequest !== undefined);
  return requests.length > 0 || access.connectDevices.length > 0
    ? ConnectDevicesSection(h, requests, access.connectDevices, busy, m)
    : null;
};

const AccessSettingsModel = Schema.Struct({
  environment: Schema.NullOr(AccessEnvironment),
  permissionsOpen: Schema.Boolean,
  machineMenu: MachineMenuState,
  clientsOpen: Schema.Boolean,
  useInAnotherApp: Schema.Boolean,
  /** The clock "Expires in" and "Connected for" read, ticked while the clients list shows. */
  nowMs: Schema.Number,
  draft: Schema.NullOr(PairingDraft),
  creating: Schema.Boolean,
  created: Schema.NullOr(AgentsCreatedPairing),
  sharing: Schema.NullOr(Schema.String),
  copied: Schema.NullOr(Schema.String),
  revoking: Schema.NullOr(Schema.String),
  pendingConnectRevoke: Schema.NullOr(PendingConnectRevoke),
  error: Schema.NullOr(Schema.String),
});

export const AccessSettings = Html.component({
  name: "AccessSettings",
  props: SettingsSectionProps,
  model: AccessSettingsModel,
  message: AccessSettingsMessage,
  reads: { i18n: I18n },
  queries: {
    access: {
      query: GetAgentsAccess,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    // The MCP URL row prefers the T3 Connect tunnel's address for the backend this app runs.
    linkState: {
      query: GetCloudLinkState,
      args: ({ model }) =>
        hasCloudPublicConfig() && model.environment?.primary === true
          ? { environmentId: model.environment.environmentId }
          : undefined,
    },
  },
  restore: (model) => ({
    ...model,
    machineMenu: "closed" as const,
    created: null,
    sharing: null,
    copied: null,
    creating: false,
    revoking: null,
    pendingConnectRevoke: null,
  }),
})
  .make({
    init: () => ({
      environment: null,
      permissionsOpen: false,
      machineMenu: "closed",
      clientsOpen: false,
      useInAnotherApp: false,
      nowMs: Date.now(),
      draft: null,
      creating: false,
      created: null,
      sharing: null,
      copied: null,
      revoking: null,
      pendingConnectRevoke: null,
      error: null,
    }),
    subscriptions: ({ model }) => [
      model.clientsOpen || model.created !== null
        ? Subscription.make(
            "access-clock",
            Stream.tick("1 second").pipe(
              Stream.map(() => AccessSettingsMessage.Ticked({ nowMs: Date.now() })),
            ),
          )
        : null,
      Subscription.make(
        "access-environment",
        Stream.unwrap(
          Effect.map(
            Effect.all([
              Effect.service(ServerConfig.ServerConfig),
              Effect.service(Environments.Environments),
            ]),
            ([service, environments]) =>
              Stream.zipLatest(service.config, environments.entries).pipe(
                Stream.map(([config, entries]) =>
                  AccessSettingsMessage.ReceivedEnvironment({
                    environment: {
                      environmentId: config.environment.environmentId,
                      ...((entry) => ({
                        address: entry?.address ?? null,
                        primary: entry?.primary ?? false,
                      }))(
                        entries.find(
                          (entry) => entry.environmentId === config.environment.environmentId,
                        ),
                      ),
                      label: config.environment.label,
                      machine: resolveEnvironmentMachineKind(config),
                      detectedMachine: config.environment.platform.machine ?? null,
                      serverVersion: config.environment.serverVersion,
                      authPolicy: config.auth.policy,
                      directEndpointCount: config.directEndpoints?.length ?? 0,
                      previewTunnelSetting:
                        config.environment.capabilities.previewTunnelSetting === true,
                      previewTunnel: allowsPreviewTunnel(config),
                      previewTunnelManagedOff:
                        config.managedPolicy?.limits?.previewTunnel === false,
                      requireConnectDeviceApproval:
                        config.settings.requireConnectDeviceApproval ?? null,
                    },
                  }),
                ),
                Stream.catch(() => Stream.empty),
              ),
          ),
        ),
      ),
    ],
    update: {
      ReceivedEnvironment: ($, { environment }) => $.evolve({ environment }),
      ToggledPermissions: ($) => $.evolve({ permissionsOpen: (open) => !open }),
      RequestedOpenMachineMenu: ($) => $.evolve({ machineMenu: "root" }),
      RequestedCloseMachineMenu: ($) => $.evolve({ machineMenu: "closed" }),
      RequestedOpenIconMenu: ($) => $.evolve({ machineMenu: "icon" }),
      RequestedCloseIconMenu: ($) =>
        $.evolve({ machineMenu: (menu) => (menu === "icon" ? "root" : menu) }),
      PickedMachineIcon: ($, { kind }) => {
        const environment = $.model.environment;
        if (environment === null) return $.evolve({ machineMenu: "closed" });
        return $.evolve({
          machineMenu: "closed",
          environment: { ...environment, machine: kind },
        }).run(
          SaveServerSettings.make({
            patch: {
              environmentIcon: kind === (environment.detectedMachine ?? "server") ? null : kind,
            },
          }).pipe(agentsResult((error) => AccessSettingsMessage.CompletedSaveSettings({ error }))),
        );
      },
      ToggledPreviewTunnel: ($, { enabled }) =>
        $.evolve({
          environment: (environment) =>
            environment === null ? null : { ...environment, previewTunnel: enabled },
        }).run(
          SaveServerSettings.make({ patch: { enablePreviewTunnel: enabled } }).pipe(
            agentsResult((error) => AccessSettingsMessage.CompletedSaveSettings({ error })),
          ),
        ),
      CompletedSaveSettings: ($, { error }) => (error === null ? $.model : $.evolve({ error })),
      ToggledClients: ($) => $.evolve({ clientsOpen: (open) => !open, nowMs: Date.now() }),
      Ticked: ($, { nowMs }) => $.evolve({ nowMs }),
      PressedUseInAnotherApp: ($) => $.evolve({ useInAnotherApp: true }),
      ClosedUseInAnotherApp: ($) => $.evolve({ useInAnotherApp: false }),
      PressedCreateLink: ($) => $.evolve({ draft: { label: "", scopes: STANDARD_SCOPES } }),
      RequestedCloseCreateDialog: ($) => ($.model.creating ? $.model : $.evolve({ draft: null })),
      ChangedPairingLabel: ($, { value }) =>
        $.evolve({ draft: (draft) => (draft === null ? null : { ...draft, label: value }) }),
      ToggledPairingScope: ($, { scope, checked }) =>
        $.evolve({
          draft: (draft) =>
            draft === null
              ? null
              : { ...draft, scopes: togglePairingScope(draft.scopes, scope, checked) },
        }),
      PressedReadOnlyPreset: ($) =>
        $.evolve({
          draft: (draft) => (draft === null ? null : { ...draft, scopes: READ_ONLY_SCOPES }),
        }),
      PressedStandardPreset: ($) =>
        $.evolve({
          draft: (draft) => (draft === null ? null : { ...draft, scopes: STANDARD_SCOPES }),
        }),
      PressedSubmitPairing: ($) => {
        const draft = $.model.draft;
        if (draft === null || $.model.creating || draft.scopes.length === 0) return $.model;
        const label = draft.label.trim();
        return $.evolve({ creating: true, error: null }).run(
          CreatePairingLink.make({
            label: label.length > 0 ? label : null,
            scopes: draft.scopes,
          }).pipe(
            Command.match({
              onSuccess: (created) =>
                AccessSettingsMessage.CompletedCreatePairing({ created, error: null }),
              onFailure: (error) =>
                AccessSettingsMessage.CompletedCreatePairing({
                  created: null,
                  error: SettingsAgentsApi.settingsAgentsErrorText(error),
                }),
            }),
          ),
        );
      },
      CompletedCreatePairing: ($, { created, error }) =>
        created === null
          ? $.evolve({ creating: false, error })
          : $.evolve({
              creating: false,
              created,
              sharing: created.id,
              copied: null,
              draft: null,
              error: null,
            }),
      ToggledShare: ($, { id }) =>
        $.evolve({ sharing: (sharing) => (sharing === id ? null : id), copied: null }),
      PressedCopy: ($, { text, label }) =>
        $.run(
          CopyAgentsText.make({ text, label }).pipe(
            Command.match({
              onSuccess: () => AccessSettingsMessage.CompletedCopy({ label, error: null }),
              onFailure: (error) =>
                AccessSettingsMessage.CompletedCopy({ label, error: error.message }),
            }),
          ),
        ),
      PressedCopyMcpUrl: ($, { url }) =>
        $.run(
          CopyAgentsText.make({ text: url, label: "mcp" }).pipe(
            Command.match({
              onSuccess: () => AccessSettingsMessage.CompletedCopyMcpUrl({ url, failed: false }),
              onFailure: () => AccessSettingsMessage.CompletedCopyMcpUrl({ url, failed: true }),
            }),
          ),
        ),
      CompletedCopyMcpUrl: ($, { url, failed }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add(
            !failed
              ? {
                  id: "access:mcp-url",
                  variant: "success",
                  title: m(msg("MCP URL copied")),
                  description: m(
                    msg`Add it to an agent, e.g. claude mcp add --transport http t3 ${{ url }}`,
                  ),
                }
              : {
                  id: "access:mcp-url",
                  variant: "error",
                  title: m(msg("Could not copy MCP URL")),
                  description: m(msg("Failed to copy MCP URL to the clipboard.")),
                },
          ),
        );
      },
      CompletedCopy: ($, { label, error }) => {
        if (error === null) return $.evolve({ copied: label });
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "access:copy",
            variant: "error",
            title:
              label === "link"
                ? m(msg("Could not copy pairing URL"))
                : m(msg("Could not copy pairing code")),
            description: error,
          }),
        );
      },
      PressedRevoke: ($, { action, id, title }) => {
        if ($.model.revoking !== null) return $.model;
        // With approval off a revoked T3 Connect device signs straight back in, so offer to turn
        // it on first (apps/web's RevokeConnectDeviceDialog). Older servers have no such setting.
        if (title !== null && $.model.environment?.requireConnectDeviceApproval === false) {
          return $.evolve({
            pendingConnectRevoke: { title, action, id, turnOnApproval: true, busy: false },
          });
        }
        return $.evolve({ revoking: revokingKey(action, id), error: null }).run(
          accessAction(action, id),
        );
      },
      CompletedRevokeOthers: ($, { revoked, error }) => {
        const done = $.evolve({ revoking: null, pendingConnectRevoke: null, error });
        if (revoked === null) return done;
        const m = messagesFor($.reads.i18n.locale);
        return done.send(
          Toast.Owner,
          Toast.add({
            id: "access:revoke-others",
            variant: "success",
            title:
              revoked === 1
                ? m(msg("Revoked 1 other client"))
                : m(
                    msg`${plural({ count: revoked }, { other: gtPart`Revoked ${{ count: revoked }} clients` })}`,
                  ),
            description: m(
              msg("Other paired clients will need a new pairing link before reconnecting."),
            ),
          }),
        );
      },
      PressedApproveDevice: ($, { id }) =>
        $.model.revoking !== null
          ? $.model
          : $.evolve({ revoking: id, error: null }).run(accessAction("approveConnectDevice", id)),
      ToggledTurnOnApproval: ($, { checked }) =>
        $.evolve({
          pendingConnectRevoke: (pending) =>
            pending === null ? null : { ...pending, turnOnApproval: checked },
        }),
      RequestedCloseConnectRevoke: ($) =>
        $.model.pendingConnectRevoke?.busy === true
          ? $.model
          : $.evolve({ pendingConnectRevoke: null }),
      PressedConfirmConnectRevoke: ($) => {
        const pending = $.model.pendingConnectRevoke;
        if (pending === null || pending.busy) return $.model;
        const busy = $.evolve({ pendingConnectRevoke: { ...pending, busy: true }, error: null });
        return pending.turnOnApproval
          ? busy.run(
              SaveServerSettings.make({ patch: { requireConnectDeviceApproval: true } }).pipe(
                agentsResult((error) => AccessSettingsMessage.CompletedRequireApproval({ error })),
              ),
            )
          : busy
              .evolve({ revoking: revokingKey(pending.action, pending.id) })
              .run(accessAction(pending.action, pending.id));
      },
      CompletedRequireApproval: ($, { error }) => {
        const pending = $.model.pendingConnectRevoke;
        if (pending === null) return $.model;
        return error === null
          ? $.evolve({ revoking: revokingKey(pending.action, pending.id) }).run(
              accessAction(pending.action, pending.id),
            )
          : $.evolve({ pendingConnectRevoke: { ...pending, busy: false }, error });
      },
      CompletedAccessAction: ($, { error }) =>
        $.evolve({ revoking: null, pendingConnectRevoke: null, error }),
      DismissedError: ($) => $.evolve({ error: null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const access = h.queries.access;
      return Settings.Page(h).children(
        model.environment
          ? EnvironmentSection(
              h,
              model.environment,
              AsyncResult.isSuccess(access) ? access.value : null,
              model.permissionsOpen,
              model.machineMenu,
              Option.getOrNull(AsyncResult.value(h.queries.linkState)),
              m,
            )
          : null,
        AuthorizedClients(h, access, model, m),
        AsyncResult.isSuccess(access)
          ? connectDevicesSection(h, access.value, model.revoking, m)
          : null,
        model.pendingConnectRevoke ? ConnectRevokeDialog(h, model.pendingConnectRevoke, m) : null,
        model.draft ? CreateDialog(h, model.draft, model.creating, m) : null,
        model.useInAnotherApp
          ? UseInAnotherAppDialog(h, {
              props: { environmentLabel: model.environment?.label ?? null },
              onEmit: () => AccessSettingsMessage.ClosedUseInAnotherApp(),
            })
          : null,
        model.error === null
          ? null
          : AgentsBanner(
              h,
              {
                tone: "error",
                text: model.error,
                onDismiss: AccessSettingsMessage.DismissedError(),
              },
              m,
            ),
      );
    },
  })
  .pipe(
    Component.provide([
      GetAgentsAccess.layer,
      GetCloudLinkState.layer,
      RunAccessAction.layer,
      RevokeOtherClients.layer,
      CreatePairingLink.layer,
      CopyAgentsText.layer,
      SaveServerSettings.layer,
    ]),
  );
