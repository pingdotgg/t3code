import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  allowsPreviewTunnel,
  isManagedSettingPath,
  ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ENVIRONMENT_MACHINE_KINDS,
  EnvironmentMachineKind,
  isEnvironmentMachineKind,
} from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { ClientServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthRelayConfigureScope,
} from "@t3tools/contracts/auth";
import { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import { DesktopServerExposureStateSchema } from "@t3tools/contracts/ipc";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { Check, ChevronRight, Ellipsis, Pencil, Pin, PinOff, QrCode as QrCodeIcon } from "lucide";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { CloudConfigured } from "../../cloud/publicConfig.ts";
import { GetCloudLinkState } from "../cloud/t3ConnectCommands.ts";
import { accessMcpUrl, togglePairingScope } from "./connections/accessLogic.ts";
import {
  canSaveRename,
  RenameEnvironmentDialog,
  type RenameTarget,
  renameValue,
} from "./connections/renameEnvironment.ts";
import {
  environmentPinFailedToast,
  SetEnvironmentPinned,
  setEnvironmentPinned,
} from "./connections/environmentPin.ts";
import {
  defaultEndpointKey,
  isHostedAppPairingUrl,
  pairingShare,
  selectedShareOption,
} from "./connections/pairingShare.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import {
  LiveServerUpdate,
  ServerUpdateAction,
  ServerUpdateProgress,
  type ServerUpdateView,
  updateTargetOf,
} from "./connections/ServerUpdate.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as Environments from "../../services/Environments.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { AccessAction } from "./AgentsCommands.ts";
import { MACHINE_KIND_LABELS, MachineIcon } from "./AgentsMachineIcon.ts";
import {
  AgentsCreatedPairing,
  type AgentsAccess,
  type AgentsPairingLink,
  AgentsEnvironmentTag,
  AgentsAccessTag,
} from "../../domain/settings/AgentsModel.ts";
import { GetAgentsAccess } from "../../queries/settings/GetAgentsAccess.ts";
import { GetDeviceKey } from "../../queries/settings/GetAccessAcrossEnvironments.ts";
import { SharedThreadsSettings } from "./SharedThreadsSettings.ts";
import { AccessClientsSettings, CREATE_LINK_TARGET } from "./AccessClientsSettings.ts";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import type { SessionGrantsResult } from "./connections/connectionsData.ts";
import { UseInAnotherAppDialog } from "./IntegrationsSettings.ts";
import { READ_ONLY_SCOPES, STANDARD_SCOPES, TERMINAL_OPERATE_SCOPE } from "./AgentsScopes.ts";
import { formatExpiresInLabel } from "../../lib/time.ts";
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
import { DesktopWindow } from "../../lib/desktop.ts";
import {
  Button,
  Checkbox,
  Dialog,
  Input,
  LucideIcon,
  Menu,
  QrCode,
  Settings,
  Switch,
  Textarea,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsClipboardError } from "../../services/settings/AgentsDevicesApi.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

/** What the access page reads from the server config. */
const AccessEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  /** The saved address of a machine other than this page's own; null for the page's. */
  address: Schema.NullOr(Schema.String),
  /** The environment the page or, in the desktop app, the app itself runs. */
  primary: Schema.Boolean,
  /** Saved on this device, so it can be pinned; and whether it is. */
  registered: Schema.Boolean,
  pinned: Schema.Boolean,
  /** The server accepts a new `environmentName`. */
  renamable: Schema.Boolean,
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
  managedPolicy: Schema.NullOr(ManagedPolicySummary),
  /** Null on servers without the setting. */
  requireConnectDeviceApproval: Schema.NullOr(Schema.Boolean),
  /** The server lists the threads it shares through a guest link. */
  guestShareList: Schema.Boolean,
});
type AccessEnvironment = typeof AccessEnvironment.Type;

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

// apps/web useCopyToClipboard's default timeout.
export const WaitBeforeCopyReset = Command.make(
  "settings/AccessSettings/WaitBeforeCopyReset",
  { args: { copy: Schema.Number } },
  ({ copy }) =>
    Effect.sleep("2 seconds").pipe(Effect.as(AccessSettingsMessage.ElapsedCopyFeedback({ copy }))),
);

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
  PressedPinMachine: { pinned: Schema.Boolean },
  PressedRenameMachine: {},
  ChangedRenameMachine: { value: Schema.String },
  PressedSaveRenameMachine: {},
  RequestedCloseRenameMachine: {},
  CompletedRenameMachine: { error: Schema.NullOr(Schema.String) },
  CompletedPinMachine: { pinned: Schema.Boolean, error: Schema.NullOr(Schema.String) },
  ToggledPermissions: {},
  RequestedOpenMachineMenu: {},
  RequestedCloseMachineMenu: {},
  RequestedOpenIconMenu: {},
  RequestedCloseIconMenu: {},
  PickedMachineIcon: { kind: EnvironmentMachineKind },
  ToggledPreviewTunnel: { enabled: Schema.Boolean },
  CompletedSaveSettings: { error: Schema.NullOr(Schema.String) },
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
  PickedShareEndpoint: { endpointId: Schema.String },
  PressedReveal: { value: Schema.String },
  ClosedReveal: {},
  CompletedCopyMcpUrl: { url: Schema.String, failed: Schema.Boolean },
  CompletedCopy: {
    label: Schema.Literals(["link", "code"]),
    text: Schema.String,
    error: Schema.NullOr(Schema.String),
  },
  ElapsedCopyFeedback: { copy: Schema.Number },
  PressedRevoke: { action: AccessAction, id: Schema.String },
  PressedApproveDevice: { id: Schema.String },
  OpenedLink: { linkId: Schema.String },
  OpenedRequest: {},
  ClosedLink: {},
  CompletedAccessAction: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
type Msg = typeof AccessSettingsMessage.Type;

export const AccessSettingsEvents = UiSchema.TaggedEnum({
  /** A device waiting in the Clients table: its row under T3 Connect devices, to approve. */
  RequestedScrollTarget: { targetId: Schema.String },
});
type H = Html.H<Msg>;

// apps/web/src/components/settings/itemRows.ts.
/** Where a device waiting for approval is approved. */
export const CONNECT_DEVICES_SECTION_ID = "connect-devices";

const ITEM_ROW = "first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4";
const ITEM_ROW_INNER = "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between";

/** apps/web's clipboard check: a secure page with the async clipboard API. */
const canCopyToClipboard = () =>
  typeof window !== "undefined" &&
  window.isSecureContext &&
  typeof navigator.clipboard?.writeText === "function";

const DesktopNetworkAccess = Schema.Struct({
  exposure: DesktopServerExposureStateSchema,
  endpoints: Schema.Array(AdvertisedEndpoint),
});
type DesktopNetworkAccess = typeof DesktopNetworkAccess.Type;

/** The desktop backend's exposure and the endpoints it advertises for pairing. */
class GetDesktopNetworkAccess extends Query.Service<GetDesktopNetworkAccess>()(
  "settings/AccessSettings/GetDesktopNetworkAccess",
  {
    success: DesktopNetworkAccess,
    error: Schema.Union([
      DesktopHost.DesktopHostUnavailableError,
      DesktopHost.DesktopHostCallError,
    ]),
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return () => host.networkAccess;
    }),
  );
}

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
          "cursor-help underline decoration-border underline-offset-2 focus-visible:outline-hidden hover:text-foreground focus-visible:text-foreground",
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

/** The rename dialog's view of the environment this page reads, which is connected. */
const renameTargetOfAccess = (
  environment: AccessEnvironment,
  grants: SessionGrantsResult | null,
): RenameTarget => ({
  label: environment.label,
  connected: true,
  renamable: environment.renamable,
  grants,
});

const MachineMenuState = Schema.Literals(["closed", "root", "icon"]);
type MachineMenu = typeof MachineMenuState.Type;

/** apps/web's "More actions for this machine" menu with its EnvironmentIconMenu submenu. */
const MachineMenu = (h: H, environment: AccessEnvironment, open: MachineMenu, m: Messages) => {
  const pinLabel = environment.pinned
    ? m(msg({ context: "verb, unpin an environment" })`Unpin`)
    : m(msg({ context: "verb, pin an environment" })`Pin`);
  return Menu.Root(h, {
    key: "machine-menu",
    props: {
      open: open !== "closed",
      items: [
        ...(environment.registered ? [{ value: "pin", label: pinLabel }] : []),
        { value: "icon", label: m(msg("Icon")) },
        { value: "rename", label: m(msg("Rename…")) },
      ],
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => AccessSettingsMessage.RequestedOpenMachineMenu(),
      onClose: () => AccessSettingsMessage.RequestedCloseMachineMenu(),
      onPick: (value) =>
        value === "pin"
          ? AccessSettingsMessage.PressedPinMachine({ pinned: !environment.pinned })
          : value === "rename"
            ? AccessSettingsMessage.PressedRenameMachine()
            : undefined,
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
          environment.registered
            ? Menu.Item(h, menu, { value: "pin" })
                .key("pin")
                .children(LucideIcon(h, environment.pinned ? PinOff : Pin, { size: 16 }), pinLabel)
            : null,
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
          Menu.Item(h, menu, { value: "rename" })
            .key("rename")
            .children(LucideIcon(h, Pencil, { size: 16 }), m(msg("Rename…"))),
        ),
      ),
  });
};

const EnvironmentSection = (
  h: H,
  environment: AccessEnvironment,
  grants: SessionGrantsResult | null,
  permissionsOpen: boolean,
  machineMenu: MachineMenu,
  linkState: EnvironmentCloudLinkStateResult | null,
  update: ServerUpdateView | null,
  desktop: boolean,
  cloud: boolean,
  m: Messages,
) => {
  const address = environment.address ?? pageOrigin();
  const updateTarget = updateTargetOf(update);
  const updateState = update?.state._tag ?? "Idle";
  // apps/web shows the version, exposure and MCP rows only for the backend this app runs.
  const mcp = environment.primary ? accessMcpUrl(address, linkState) : null;
  const accessible =
    environment.authPolicy === "remote-reachable" ||
    (environment.authPolicy === "loopback-browser" && environment.directEndpointCount > 0);
  const canWriteAccess = grantsScope(grants, AuthAccessWriteScope);
  const policy = environment.managedPolicy ?? undefined;
  const previewTunnelDenial =
    managedCapabilityDenial(policy, "previewTunnel", m) ??
    (policy !== undefined && isManagedSettingPath(policy, "enablePreviewTunnel")
      ? m(msg`Managed by ${{ organization: policy.organization }}.`)
      : undefined);
  return Settings.Section(h, {
    id: "connections-environment",
    title: environment.label,
    icon: MachineIcon(h, environment.machine),
    headerAction: MachineMenu(h, environment, machineMenu, m),
    children: [
      // apps/web: only a session that may maintain this app's own backend sees its version.
      environment.primary && grantsScope(grants, AuthEnvironmentMaintainScope)
        ? Settings.Row(h, {
            title: m(msg("Version")),
            description:
              updateState !== "Idle"
                ? ServerUpdateProgress(h, update, m)
                : `${environment.serverVersion} · ${displayUrl(address)}`,
            controls: [
              updateTarget !== null && updateState !== "Running"
                ? ServerUpdateAction(h, {
                    key: `server-update:${environment.environmentId}`,
                    props: {
                      environmentId: environment.environmentId,
                      label: environment.label,
                      appearance: "button",
                      ...(updateState === "Failed"
                        ? {}
                        : { updateLabel: m(msg`Update to ${{ version: updateTarget }}`) }),
                    },
                  })
                : updateState === "Idle"
                  ? h.span.class("text-xs text-muted-foreground").children(m(msg("Up to date")))
                  : null,
            ],
          })
        : null,
      // The desktop app controls the exposure of the backend it hosts, the page's own.
      !environment.primary
        ? null
        : desktop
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
      desktop && environment.primary ? DesktopWslRows(h, {}) : null,
      cloud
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
            // apps/web's managed row: the switch goes inert and says who manages it.
            control: h.span
              .class("inline-flex")
              .attr("title", previewTunnelDenial)
              .children(
                Switch(h, {
                  checked: environment.previewTunnel,
                  disabled:
                    environment.previewTunnelManagedOff ||
                    previewTunnelDenial !== undefined ||
                    !canWriteAccess,
                  label: m(msg("Allow the preview tunnel")),
                  onToggle: AccessSettingsMessage.ToggledPreviewTunnel({
                    enabled: !environment.previewTunnel,
                  }),
                }),
              ),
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
          ? grants === null
            ? h.p
                .class("py-3 text-xs text-muted-foreground")
                .children(m(msg("Checking permissions…")))
            : h.div.class("space-y-3 py-3 text-xs").children(
                h.p
                  .class("text-muted-foreground")
                  .children(m(msg("These permissions apply to this client’s current connection."))),
                h.ul.class("grid gap-x-6 gap-y-2 sm:grid-cols-2").children(
                  AUTH_SCOPE_OPTIONS.map((option) =>
                    h.li
                      .key(option.scope)
                      .class("flex items-start justify-between gap-3")
                      .children(
                        h.span.children(m(option.title)),
                        h.span
                          .class("shrink-0 text-muted-foreground")
                          .children(
                            grantsScope(grants, option.scope)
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

/** What a pairing link row needs besides the link, shared by every row on the page. */
interface PairingRowContext {
  readonly endpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly endpointUrl: string | null;
  readonly servedByEnvironment: boolean;
  readonly defaultKey: string | null;
  readonly pickedEndpoint: string | null;
  readonly revoking: string | null;
  readonly nowMs: number;
  readonly canWrite: boolean;
  readonly canCopy: boolean;
  /** The value last copied, whose button says Copied for a moment. */
  readonly copied: string | null;
}

/** apps/web's copy button label: a check and "Copied" for a moment after a copy. */
const copyLabel = (h: H, copied: boolean, label: string, m: Messages) =>
  copied ? [LucideIcon(h, Check, { size: 14 }), m(msg("Copied"))] : [label];

const PairingLinkRow = (
  h: H,
  context: PairingRowContext,
  link: AgentsPairingLink,
  credential: string | null,
  shareOpen: boolean,
  m: Messages,
) => {
  const { revoking } = context;
  const share =
    credential === null
      ? null
      : pairingShare({
          credential,
          endpoints: context.endpoints,
          endpointUrl: context.endpointUrl,
          servedByEnvironment: context.servedByEnvironment,
          defaultKey: context.defaultKey,
          href: typeof window === "undefined" ? "http://localhost/" : window.location.href,
          m,
        });
  const url = share?.url ?? null;
  const option = share === null ? null : selectedShareOption(share.options, context.pickedEndpoint);
  const qrUrl = option?.url ?? url;
  const qrShareable = option?.qrShareable ?? true;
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
                h.h3
                  .attr("data-broadcast-private", "")
                  .class("text-sm font-medium text-foreground")
                  .children(name),
              ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                h.span
                  .attr("title", formatAccessTimestamp(link.expiresAt))
                  .children(formatExpiresInLabel(link.expiresAt, context.nowMs, m)),
                h.span.attr("aria-hidden", "true").children(" · "),
                ScopeSummary(h, `scopes:${link.id}`, link.scopes, m(msg("Pairing link scopes")), m),
              ),
            credential === null
              ? h.p
                  .class("text-2xs text-muted-foreground/70")
                  .children(m(msg("Create a new link to share from this client.")))
              : url === null
                ? h.p
                    .class("text-2xs text-muted-foreground/70")
                    .children(
                      m(
                        msg(
                          "Copy the token and pair from another client using this backend's reachable host.",
                        ),
                      ),
                    )
                : null,
          ),
        h.div.class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end").children(
          url !== null && context.canCopy
            ? Button(h, {
                size: "xs",
                variant: "outline",
                onPress: AccessSettingsMessage.ToggledShare({ id: link.id }),
              })
                .attr("aria-expanded", shareOpen ? "true" : "false")
                .children(LucideIcon(h, QrCodeIcon, { size: 14 }), m(msg("Share")))
            : null,
          credential === null
            ? null
            : context.canCopy
              ? url === null
                ? Button(h, {
                    size: "xs",
                    variant: "outline",
                    onPress: AccessSettingsMessage.PressedCopy({ text: credential, label: "code" }),
                  }).children(
                    ...copyLabel(h, context.copied === credential, m(msg("Copy code")), m),
                  )
                : null
              : Button(h, {
                  size: "xs",
                  variant: "outline",
                  onPress: AccessSettingsMessage.PressedReveal({ value: url ?? credential }),
                }).children(url === null ? m(msg("Show code")) : m(msg("Show link"))),
          Button(h, {
            size: "xs",
            variant: "destructive-outline",
            disabled: revoking === link.id || !context.canWrite,
            onPress: AccessSettingsMessage.PressedRevoke({
              action: "revokePairingLink",
              id: link.id,
            }),
          })
            .attr("aria-label", m(msg`Revoke ${{ name }}`))
            .children(revoking === link.id ? m(msg("Revoking…")) : m(msg("Revoke"))),
        ),
      ),
      shareOpen && qrUrl !== null && credential !== null && share !== null
        ? h.div
            .class(
              "mt-3 flex flex-col gap-4 border-t border-border/50 pt-3 sm:flex-row sm:items-start sm:justify-between",
            )
            .children(
              h.div.class("min-w-0 flex-1 space-y-3").children(
                share.options.length > 1
                  ? h.div
                      .class("space-y-1.5")
                      .attr("role", "radiogroup")
                      .attr("aria-label", m(msg("Endpoint the pairing QR code and URL use")))
                      .children(
                        h.p
                          .class("text-2xs text-muted-foreground/70")
                          .children(m(msg("Reach this machine via"))),
                        share.options.map((entry) => {
                          const selected = entry.id === option?.id;
                          return h.button
                            .key(entry.id)
                            .attr("type", "button")
                            .attr("role", "radio")
                            .attr("aria-checked", selected ? "true" : "false")
                            .class(
                              "flex w-full items-baseline gap-2 rounded-lg border px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-checked:focus-visible:outline-4 forced-colors:aria-checked:focus-visible:outline-double forced-colors:aria-checked:focus-visible:-outline-offset-4",
                              selected
                                ? "border-foreground/60 bg-muted/30 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                                : "border-border/50 hover:bg-muted/20",
                            )
                            .on(
                              "click",
                              AccessSettingsMessage.PickedShareEndpoint({ endpointId: entry.id }),
                            )
                            .children(
                              h.span
                                .class(
                                  "text-xs font-medium",
                                  selected ? "text-foreground" : "text-muted-foreground",
                                )
                                .children(entry.label),
                              h.span
                                .class("min-w-0 truncate text-2xs text-muted-foreground/70")
                                .children(entry.detail),
                            );
                        }),
                      )
                  : null,
                h.div
                  .class(
                    "flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5",
                  )
                  .children(
                    h.code
                      .attr("data-broadcast-private", "")
                      .attr("title", qrUrl)
                      .class("min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground")
                      .children(qrUrl),
                    Button(h, {
                      size: "xs",
                      variant: "ghost",
                      onPress: AccessSettingsMessage.PressedCopy({ text: qrUrl, label: "link" }),
                    })
                      .class("shrink-0")
                      .children(...copyLabel(h, context.copied === qrUrl, m(msg("Copy link")), m)),
                  ),
                Button(h, {
                  size: "xs",
                  variant: "ghost",
                  onPress: AccessSettingsMessage.PressedCopy({ text: credential, label: "code" }),
                }).children(
                  ...copyLabel(h, context.copied === credential, m(msg("Copy code only")), m),
                ),
              ),
              qrShareable
                ? h.div
                    .class("w-fit shrink-0 self-center rounded-xl bg-white p-3 sm:self-start")
                    .children(
                      QrCode(h, {
                        value: qrUrl,
                        size: 168,
                        level: "M",
                        marginSize: 1,
                        title: m(msg("Pairing link. Scan to open on another device")),
                      }),
                    )
                : h.div
                    .class(
                      "flex size-[192px] shrink-0 items-center justify-center self-center rounded-xl border border-border/50 p-4 sm:self-start",
                    )
                    .children(
                      h.p
                        .class("text-center text-2xs text-muted-foreground/70")
                        .children(
                          m(
                            msg(
                              "No QR for this endpoint. Another device scanning a loopback link would dial itself; copy the URL for use on this machine instead.",
                            ),
                          ),
                        ),
                    ),
            )
        : null,
    );
};

/** apps/web's reveal dialog for when the clipboard is unavailable: the value, to copy by hand. */
const RevealDialog = (
  h: H,
  value: string,
  credential: string | null,
  canCopy: boolean,
  copied: string | null,
  m: Messages,
) => {
  const isUrl = value !== credential;
  const hosted = isUrl && isHostedAppPairingUrl(value);
  return Dialog.Root(h, {
    key: "pairing-reveal",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => AccessSettingsMessage.ClosedReveal() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              isUrl
                ? hosted
                  ? m(msg("Hosted app pairing link"))
                  : m(msg("Pairing link"))
                : m(msg("Pairing code")),
            ),
            Dialog.Description(h, dialog).children(
              isUrl
                ? hosted
                  ? m(
                      msg(
                        "Clipboard copy is unavailable here. Open or manually copy this hosted app link on the device you want to connect.",
                      ),
                    )
                  : m(
                      msg(
                        "Clipboard copy is unavailable here. Open or manually copy this full pairing URL on the device you want to connect.",
                      ),
                    )
                : m(
                    msg(
                      "Clipboard copy is unavailable here. Manually copy this code into another client.",
                    ),
                  ),
            ),
          ),
          Dialog.Panel(h).children(
            Textarea(h)
              .attr("data-broadcast-field", "")
              .attr("readonly", "")
              .attr("rows", String(isUrl ? 4 : 3))
              .value(value),
            // A loopback link would make the scanning device dial itself.
            isUrl && !isLocalLoopbackHost(URL.parse(value)?.hostname ?? "")
              ? h.div
                  .class("flex justify-center rounded-xl border border-border/60 bg-muted/30 p-4")
                  .children(
                    QrCode(h, {
                      value,
                      size: 132,
                      level: "M",
                      marginSize: 2,
                      title: m(msg("Pairing link. Scan to open on another device")),
                    }),
                  )
              : null,
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "outline",
              onPress: AccessSettingsMessage.ClosedReveal(),
            }).children(m(msg("Done"))),
            canCopy && credential !== null
              ? Button(h, {
                  variant: "outline",
                  onPress: AccessSettingsMessage.PressedCopy({ text: credential, label: "code" }),
                }).children(...copyLabel(h, copied === credential, m(msg("Copy code")), m))
              : null,
          ),
        ],
      }),
  });
};

const ConnectDevicesSection = (
  h: H,
  requests: ReadonlyArray<AgentsPairingLink>,
  busy: string | null,
  canWrite: boolean,
  m: Messages,
) =>
  Settings.Section(h, {
    id: CONNECT_DEVICES_SECTION_ID,
    title: m(msg("T3 Connect devices")),
    children: requests.map((request) =>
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
                  disabled: busy === request.id || !canWrite,
                  onPress: AccessSettingsMessage.PressedRevoke({
                    action: "revokePairingLink",
                    id: request.id,
                  }),
                }).children(m(msg("Deny"))),
                Button(h, {
                  size: "xs",
                  disabled: busy === request.id || !canWrite,
                  onPress: AccessSettingsMessage.PressedApproveDevice({ id: request.id }),
                }).children(busy === request.id ? m(msg("Saving…")) : m(msg("Approve"))),
              ),
          ),
        ),
    ),
  });

const CreateDialog = (
  h: H,
  draft: typeof PairingDraft.Type,
  creating: boolean,
  delegatable: ReadonlyArray<string>,
  m: Messages,
) => {
  const selected = draft.scopes.filter((scope) => delegatable.includes(scope));
  return Dialog.Root(h, {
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
                .attr("dir", "auto")
                .attr("data-broadcast-field", "")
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
                  AUTH_SCOPE_OPTIONS.filter((option) => delegatable.includes(option.scope)).map(
                    (option) => {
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
                              checked && option.scope === AuthRelayConfigureScope
                                ? h.span
                                    .class("block text-xs text-warning")
                                    .children(
                                      m(
                                        msg(
                                          "This client can change who can issue pairing credentials.",
                                        ),
                                      ),
                                    )
                                : null,
                            ),
                        );
                    },
                  ),
                ),
              selected.length === 0
                ? h.p
                    .class("text-xs text-destructive")
                    .children(m(msg("Select at least one permission.")))
                : selected.includes(AuthAccessWriteScope)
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
              disabled: creating || selected.length === 0,
              onPress: AccessSettingsMessage.PressedSubmitPairing(),
            }).children(creating ? m(msg("Creating…")) : m(msg("Create link"))),
          ),
        ],
      }),
  });
};

const accessAction = (action: typeof AccessAction.Type, id: string) =>
  RunAccessAction.make({ action, id }).pipe(
    agentsResult((error) => AccessSettingsMessage.CompletedAccessAction({ error })),
  );

/** apps/web lists approved devices in the Clients table; only those waiting show here. */
const connectDevicesSection = (
  h: H,
  access: AgentsAccess,
  busy: string | null,
  canWrite: boolean,
  m: Messages,
) => {
  const requests = access.pairingLinks.filter((link) => link.connectRequest !== undefined);
  return requests.length > 0 ? ConnectDevicesSection(h, requests, busy, canWrite, m) : null;
};

/** apps/web's LinkDetails: one of this environment's links, shared with the code it was given. */
const LinkDialog = (
  h: H,
  context: PairingRowContext,
  environmentLabel: string,
  link: AgentsPairingLink | null,
  credential: string | null,
  shareOpen: boolean,
  m: Messages,
) =>
  Dialog.Root(h, {
    key: "access-pairing-link",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => AccessSettingsMessage.ClosedLink() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Pairing link"))),
            Dialog.Description(h, dialog)
              .attr("dir", textDirection(environmentLabel))
              .children(
                link === null
                  ? m(msg("This pairing link has been used, revoked, or has expired."))
                  : environmentLabel,
              ),
          ),
          link === null
            ? null
            : Dialog.Panel(h).children(
                h.div
                  .class(
                    "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5",
                  )
                  .children(PairingLinkRow(h, context, link, credential, shareOpen, m)),
              ),
        ],
      }),
  });

const AccessSettingsModel = Schema.Struct({
  environment: Schema.NullOr(AccessEnvironment),
  permissionsOpen: Schema.Boolean,
  machineMenu: MachineMenuState,
  /** apps/web's RenameEnvironmentDialog; its draft is null until edited, so it follows the name. */
  renaming: Schema.NullOr(
    Schema.Struct({ draft: Schema.NullOr(Schema.String), saving: Schema.Boolean }),
  ),
  /** The pairing link whose page is open. */
  openLink: Schema.NullOr(Schema.String),
  useInAnotherApp: Schema.Boolean,
  /** The clock "Expires in" and "Connected for" read, ticked while the clients list shows. */
  nowMs: Schema.Number,
  draft: Schema.NullOr(PairingDraft),
  creating: Schema.Boolean,
  created: Schema.NullOr(AgentsCreatedPairing),
  sharing: Schema.NullOr(Schema.String),
  /** The endpoint picked under "Reach this machine via"; null takes the default one. */
  shareEndpoint: Schema.NullOr(Schema.String),
  /** A pairing link or code shown to copy by hand, when the clipboard cannot. */
  reveal: Schema.NullOr(Schema.String),
  /** The value a copy button just copied; `copy` tells a newer copy's reset from an older one's. */
  copied: Schema.NullOr(Schema.Struct({ text: Schema.String, copy: Schema.Number })),
  /** The default endpoint picked under Network access on this device. */
  defaultEndpointKey: Schema.NullOr(Schema.String),
  revoking: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});

export const AccessSettings = Html.component({
  name: "AccessSettings",
  props: SettingsSectionProps,
  model: AccessSettingsModel,
  message: AccessSettingsMessage,
  events: AccessSettingsEvents,
  reads: { now: AppClock, i18n: I18n, desktop: DesktopWindow, cloud: CloudConfigured },
  queries: {
    access: {
      query: GetAgentsAccess,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    serverUpdate: {
      query: LiveServerUpdate,
      args: ({ model }) =>
        model.environment?.primary === true
          ? { environmentId: model.environment.environmentId }
          : undefined,
    },
    network: {
      query: GetDesktopNetworkAccess,
      // Only the desktop app's own backend advertises endpoints to pair through.
      args: ({ model, reads }) =>
        model.environment?.primary === true && reads.desktop ? {} : undefined,
    },
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    client: { query: LiveClientSettings, args: () => ({}), restore: false },
    deviceKey: { query: GetDeviceKey, args: () => ({}) },
    // The MCP URL row prefers the T3 Connect tunnel's address for the backend this app runs.
    linkState: {
      query: GetCloudLinkState,
      args: ({ model, reads }) =>
        reads.cloud && model.environment?.primary === true
          ? { environmentId: model.environment.environmentId }
          : undefined,
    },
  },
  restore: (model) => ({
    ...model,
    machineMenu: "closed" as const,
    renaming: null,
    created: null,
    sharing: null,
    shareEndpoint: null,
    reveal: null,
    copied: null,
    creating: false,
    revoking: null,
    openLink: null,
  }),
})
  .make({
    init: () => ({
      environment: null,
      permissionsOpen: false,
      machineMenu: "closed",
      renaming: null,
      openLink: null,
      useInAnotherApp: false,
      nowMs: 0,
      draft: null,
      creating: false,
      created: null,
      sharing: null,
      shareEndpoint: null,
      reveal: null,
      copied: null,
      defaultEndpointKey: defaultEndpointKey.read(),
      revoking: null,
      error: null,
    }),
    subscriptions: ({ model, props }) => [
      // The clients view's "Create link" menu opens this page with the dialog for a new link.
      props.searchTarget === CREATE_LINK_TARGET &&
        Subscription.make(
          "create-link-jump",
          Stream.succeed(AccessSettingsMessage.PressedCreateLink()),
        ),
      model.openLink !== null || model.created !== null
        ? Subscription.make(
            "access-clock",
            Stream.tick("1 second").pipe(
              Stream.mapEffect(() =>
                Effect.map(Clock.currentTimeMillis, (nowMs) =>
                  AccessSettingsMessage.Ticked({ nowMs }),
                ),
              ),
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
                        registered: entry !== undefined,
                        pinned: entry?.pinned === true,
                      }))(
                        entries.find(
                          (entry) => entry.environmentId === config.environment.environmentId,
                        ),
                      ),
                      label: config.environment.label,
                      renamable: config.environment.capabilities.environmentName === true,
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
                      managedPolicy: config.managedPolicy ?? null,
                      requireConnectDeviceApproval:
                        config.settings.requireConnectDeviceApproval ?? null,
                      guestShareList: config.environment.capabilities.guestShareList === true,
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
      PressedPinMachine: ($, { pinned }) => {
        const environment = $.model.environment;
        if (environment === null) return $.evolve({ machineMenu: "closed" });
        return $.evolve({ machineMenu: "closed" }).run(
          setEnvironmentPinned(environment.environmentId, pinned, (error) =>
            AccessSettingsMessage.CompletedPinMachine({ pinned, error }),
          ),
        );
      },
      CompletedPinMachine: ($, { pinned, error }) =>
        error === null
          ? $.model
          : $.send(
              Toast.Owner,
              environmentPinFailedToast(pinned, error, messagesFor($.reads.i18n.locale)),
            ),
      PressedRenameMachine: ($) =>
        $.evolve({ machineMenu: "closed", renaming: { draft: null, saving: false } }),
      ChangedRenameMachine: ($, { value }) =>
        $.evolve({
          renaming: (renaming) =>
            renaming === null
              ? null
              : { ...renaming, draft: value === $.model.environment?.label ? null : value },
        }),
      RequestedCloseRenameMachine: ($) => $.evolve({ renaming: null }),
      PressedSaveRenameMachine: ($) => {
        const renaming = $.model.renaming;
        const environment = $.model.environment;
        if (renaming === null || renaming.saving || environment === null) return $.model;
        const target = renameTargetOfAccess(
          environment,
          Option.getOrNull(AsyncResult.value($.queries.grants)),
        );
        if (!canSaveRename(renaming.draft, target, messagesFor($.reads.i18n.locale))) {
          return $.model;
        }
        // An empty name gives the environment its machine's name.
        return $.evolve({ renaming: { ...renaming, saving: true } }).run(
          SaveServerSettings.make({
            patch: { environmentName: renameValue(renaming.draft, target).trim() },
          }).pipe(agentsResult((error) => AccessSettingsMessage.CompletedRenameMachine({ error }))),
        );
      },
      CompletedRenameMachine: ($, { error }) => {
        if (error === null) return $.evolve({ renaming: null });
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          renaming: (renaming) => (renaming === null ? null : { ...renaming, saving: false }),
        }).send(
          Toast.Owner,
          Toast.add({
            id: "access-rename",
            variant: "warning",
            title: m(msg("Setting not saved")),
            description: error,
          }),
        );
      },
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
      OpenedLink: ($, { linkId }) => $.evolve({ openLink: linkId, nowMs: appClockMs($.reads.now) }),
      OpenedRequest: ($) =>
        $.emit(
          AccessSettingsEvents.RequestedScrollTarget({ targetId: CONNECT_DEVICES_SECTION_ID }),
        ),
      ClosedLink: ($) => $.evolve({ openLink: null, reveal: null }),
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
        // apps/web offers, and creates with, only the scopes this session can hand on.
        const delegatable = Option.getOrNull(AsyncResult.value($.queries.grants))?.scopes ?? [];
        const scopes = draft?.scopes.filter((scope) => delegatable.includes(scope)) ?? [];
        if (draft === null || $.model.creating || scopes.length === 0) return $.model;
        const label = draft.label.trim();
        return $.evolve({ creating: true, error: null }).run(
          CreatePairingLink.make({
            label: label.length > 0 ? label : null,
            scopes,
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
              // apps/web opens a new link for sharing as soon as the environment lists it.
              openLink: created.id,
              draft: null,
              error: null,
            }),
      PickedShareEndpoint: ($, { endpointId }) => $.evolve({ shareEndpoint: endpointId }),
      PressedReveal: ($, { value }) => $.evolve({ reveal: value }),
      ClosedReveal: ($) => $.evolve({ reveal: null }),
      ElapsedCopyFeedback: ($, { copy }) =>
        $.model.copied?.copy === copy ? $.evolve({ copied: null }) : $.model,
      ToggledShare: ($, { id }) => $.evolve({ sharing: (sharing) => (sharing === id ? null : id) }),
      PressedCopy: ($, { text, label }) =>
        $.run(
          CopyAgentsText.make({ text, label }).pipe(
            Command.match({
              onSuccess: () => AccessSettingsMessage.CompletedCopy({ label, text, error: null }),
              onFailure: (error) =>
                AccessSettingsMessage.CompletedCopy({ label, text, error: error.message }),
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
      CompletedCopy: ($, { label, text, error }) => {
        if (error === null) {
          const copy = ($.model.copied?.copy ?? 0) + 1;
          return $.evolve({ copied: { text, copy } }).run(WaitBeforeCopyReset.make({ copy }));
        }
        const m = messagesFor($.reads.i18n.locale);
        const available = canCopyToClipboard();
        // apps/web shows the value that failed to copy, so it can be copied by hand.
        return $.evolve({ reveal: text }).send(
          Toast.Owner,
          Toast.add({
            id: "access:copy",
            variant: "error",
            title: !available
              ? m(msg("Clipboard copy unavailable"))
              : label === "link"
                ? isHostedAppPairingUrl(text)
                  ? m(msg("Could not copy hosted app link"))
                  : m(msg("Could not copy pairing URL"))
                : m(msg("Could not copy pairing code")),
            description: available ? error : m(msg("Showing the full value instead.")),
          }),
        );
      },
      PressedRevoke: ($, { action, id }) =>
        $.model.revoking !== null
          ? $.model
          : $.evolve({ revoking: id, error: null }).run(accessAction(action, id)),
      PressedApproveDevice: ($, { id }) =>
        $.model.revoking !== null
          ? $.model
          : $.evolve({ revoking: id, error: null }).run(accessAction("approveConnectDevice", id)),
      CompletedAccessAction: ($, { error }) => $.evolve({ revoking: null, error }),
      DismissedError: ($) => $.evolve({ error: null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const access = h.queries.access;
      const grants = Option.getOrNull(AsyncResult.value(h.queries.grants));
      const canWrite = grantsScope(grants, AuthAccessWriteScope);
      // The 1 s tick runs only while a link shows; else the app clock. The server stamps expiry
      // times, so they are read against its clock.
      const nowMs = ((now) =>
        model.environment === null ? now : toServerClock(model.environment.environmentId, now))(
        Math.max(model.nowMs, appClockMs(h.reads.now)),
      );
      const network = Option.getOrNull(AsyncResult.value(h.queries.network));
      // apps/web counts a broadcast as on until the settings load.
      const broadcasting = Option.match(AsyncResult.value(h.queries.client), {
        onNone: () => true,
        onSome: (settings) => settings.broadcastMode,
      });
      const openLink =
        model.openLink === null
          ? null
          : AsyncResult.isSuccess(access)
            ? (access.value.pairingLinks.find(
                (link) => link.id === model.openLink && Date.parse(link.expiresAt) > nowMs,
              ) ?? null)
            : null;
      // A link just created opens once the environment lists it.
      const linkPending =
        openLink === null &&
        (model.openLink === model.created?.id || !AsyncResult.isSuccess(access));
      return Settings.Page(h).children(
        model.renaming !== null && model.environment !== null
          ? RenameEnvironmentDialog(
              h,
              {
                target: renameTargetOfAccess(model.environment, grants),
                draft: model.renaming.draft,
                saving: model.renaming.saving,
                onChange: (value) => AccessSettingsMessage.ChangedRenameMachine({ value }),
                onSave: AccessSettingsMessage.PressedSaveRenameMachine(),
                onClose: AccessSettingsMessage.RequestedCloseRenameMachine(),
              },
              m,
            )
          : null,
        model.environment === null || !(canWrite || grantsScope(grants, AuthAccessReadScope))
          ? null
          : AccessClientsSettings(h, {
              key: `access-clients:${model.environment.environmentId}`,
              props: { environmentId: model.environment.environmentId },
              onEmit: (event) => {
                switch (event._tag) {
                  case "PressedCreateLink":
                    return AccessSettingsMessage.PressedCreateLink();
                  case "PressedUseInAnotherApp":
                    return AccessSettingsMessage.PressedUseInAnotherApp();
                  case "OpenedLink":
                    return AccessSettingsMessage.OpenedLink({ linkId: event.linkId });
                  case "OpenedRequest":
                    return AccessSettingsMessage.OpenedRequest();
                }
              },
            }),
        AsyncResult.isSuccess(access) && grantsScope(grants, AuthAccessReadScope)
          ? connectDevicesSection(h, access.value, model.revoking, canWrite, m)
          : null,
        model.environment
          ? EnvironmentSection(
              h,
              model.environment,
              grants,
              model.permissionsOpen,
              model.machineMenu,
              Option.getOrNull(AsyncResult.value(h.queries.linkState)),
              Option.getOrNull(AsyncResult.value(h.queries.serverUpdate)),
              h.reads.desktop,
              h.reads.cloud,
              m,
            )
          : null,
        model.openLink === null || model.environment === null || (openLink === null && linkPending)
          ? null
          : LinkDialog(
              h,
              {
                endpoints: network?.endpoints ?? [],
                endpointUrl: network?.exposure.endpointUrl ?? null,
                servedByEnvironment: model.environment.primary,
                defaultKey: model.defaultEndpointKey,
                pickedEndpoint: model.shareEndpoint,
                revoking: model.revoking,
                nowMs,
                // apps/web: a broadcast shows the link but can't revoke it on air.
                canWrite: canWrite && !broadcasting,
                canCopy: canCopyToClipboard(),
                copied: model.copied?.text ?? null,
              },
              model.environment.label,
              openLink,
              openLink !== null && model.created?.id === openLink.id
                ? model.created.credential
                : null,
              openLink !== null && model.sharing === openLink.id,
              m,
            ),
        model.reveal === null
          ? null
          : RevealDialog(
              h,
              model.reveal,
              model.created?.credential ?? null,
              canCopyToClipboard(),
              model.copied?.text ?? null,
              m,
            ),
        model.environment?.guestShareList === true &&
          SharedThreadsSettings(h, {
            key: `shared-threads:${model.environment.environmentId}`,
            props: { environmentId: model.environment.environmentId },
          }),
        model.draft ? CreateDialog(h, model.draft, model.creating, grants?.scopes ?? [], m) : null,
        model.useInAnotherApp
          ? UseInAnotherAppDialog(h, {
              props: {
                environmentLabel: model.environment?.label ?? null,
                environmentId: model.environment?.environmentId ?? null,
              },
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
      SetEnvironmentPinned.layer,
      GetAgentsAccess.layer,
      GetSessionGrants.layer,
      GetDeviceKey.layer,
      LiveClientSettings.layer,
      GetDesktopNetworkAccess.layer,
      LiveServerUpdate.layer,
      GetCloudLinkState.layer,
      RunAccessAction.layer,
      CreatePairingLink.layer,
      CopyAgentsText.layer,
      SaveServerSettings.layer,
    ]),
  );
