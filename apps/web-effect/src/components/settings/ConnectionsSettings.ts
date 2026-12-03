import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { PullRequestRoutingPermission } from "@t3tools/client-runtime/connection";
import { Html } from "effect/ui/html";
import {
  ANOTHER_ADDRESS,
  linkDestination,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import {
  AuthMcpClientAccess,
  DesktopDiscoveredSshHostSchema,
  type DesktopDiscoveredSshHost,
  EnvironmentMachineKind,
  isEnvironmentMachineKind,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  resolveEnvironmentMachineKind,
  EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronsLeftRightEllipsis, Plus, Terminal } from "lucide";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { resolveMarkedText, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import * as Environments from "../../services/Environments.ts";
import { parsePairingUrlFields } from "./connections/pairingFields.ts";
import { confirmQuestion } from "./connections/confirmQuestion.ts";
import { RemoveT3ConnectEnvironmentDialog } from "../clerk/RemoveT3ConnectEnvironmentDialog.ts";
import { CloudEnvironmentConnectRows } from "../cloud/CloudEnvironmentConnectList.ts";
import {
  CheckLinkMint,
  ConnectDiscovery,
  ConnectOutcome,
  LinkMachine,
  LinkMachineOutcome,
  LinkToMachine,
  LoadLinkMachines,
  ConnectRelayEnvironment,
  connectDiscoverySubscription,
  refreshDiscoveryOnMount,
  relayManagedSubscription,
} from "../cloud/cloudConnectionCommands.ts";
import { RefreshRelayDiscovery } from "../cloud/t3ConnectCommands.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { ConnectionsMap, type PeerLinkSummary } from "./AgentsConnectionsMap.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";
import type { AgentsPeerLink } from "../../domain/settings/AgentsModel.ts";
import { GetAgentsPeerLinks } from "../../queries/settings/GetAgentsPeerLinks.ts";
import { AGENTS_ACCESS_LEVELS, accessLevelLabel } from "./AgentsScopes.ts";
import { AgentsBanner, StatusDot } from "./AgentsSettingsUi.ts";
import {
  SessionGrantsResult,
  loadBalancingSettings,
  savedMachine,
} from "./connections/connectionsData.ts";
import {
  ITEM_ROW,
  LoadBalancingSection,
  PullRequestSharingSection,
  SavedRow,
} from "./connections/savedEnvironmentView.ts";
import {
  ConnectSshEnvironment,
  DiscoverSshHosts,
  SSH_PROTOCOL_NAME,
  SshConnectOutcome,
  SshHostsResult,
  filterDiscoveredSshHosts,
  formatSshConnectionError,
  formatSshTarget,
  parseManualSshTarget,
  sshHostSuggestionValue,
} from "./connections/sshEnvironment.ts";
import { desktopBridge, isElectron } from "../../lib/desktop.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import {
  Alert,
  Autocomplete,
  Switch,
  AlertDescription,
  AlertLayout,
  AlertTitle,
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  Empty,
  Input,
  LucideIcon,
  NativeSelect,
  SegmentedControl,
  Select,
  Settings,
  Toast,
} from "../../ui/index.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsPeerLinksTag } from "../../domain/settings/AgentsModel.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";

const LinkDraft = Schema.Struct({
  url: Schema.String,
  pairingCode: Schema.String,
  access: AuthMcpClientAccess,
  /** The picked machine's id or ANOTHER_ADDRESS; null until the user picks. */
  choice: Schema.NullOr(Schema.String),
  selectOpen: Schema.Boolean,
  /** Machines whose minting failed, so the dialog asks for a code instead. */
  mintFailed: Schema.Array(Schema.String),
});

const AddMode = Schema.Literals(["remote", "ssh"]);

const SavedDraft = Schema.Struct({
  mode: AddMode,
  host: Schema.String,
  pairingCode: Schema.String,
  sshHost: Schema.String,
  sshUsername: Schema.String,
  sshPort: Schema.String,
  sshHostsOpen: Schema.Boolean,
  /** Set when the dialog adds a route to this saved environment instead of a new one. */
  routeTarget: Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
});

const SavedMachineSchema = Schema.Struct({
  machine: EnvironmentMachineKind,
  detected: Schema.NullOr(Schema.String),
  version: Schema.String,
});

const Fold = Schema.Literals(["load-balancing", "pull-request-sharing"]);

const EnvironmentsView = Schema.Literals(["map", "list"]);

/** Why a connection action failed, as the page's banner shows it. */
class ConnectionActionError extends Schema.TaggedError<ConnectionActionError>()(
  "ConnectionActionError",
  { message: Schema.String },
) {}

const actionError = (error: { readonly message: string }) =>
  new ConnectionActionError({ message: error.message });

/** Maps a connection action to the message the page reports it with: null, or why it failed. */
const actionResult = <M>(toMessage: (error: string | null) => M) =>
  Command.match({
    onSuccess: () => toMessage(null),
    onFailure: (error: ConnectionActionError) => toMessage(error.message),
  });

class SetEnvironmentEnabled extends Command.Service<SetEnvironmentEnabled>()(
  "settings/ConnectionsSettings/SetEnvironmentEnabled",
  {
    args: { environmentId: EnvironmentId, enabled: Schema.Boolean },
    success: Schema.Void,
    error: ConnectionActionError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, enabled }) =>
        environments
          .setEnabled(environmentId, enabled)
          .pipe(Effect.asVoid, Effect.mapError(actionError));
    }),
  );
}

/** apps/web's route removal; the page asks first, with the route and its address as the question. */
class RemoveEnvironmentRoute extends Command.Service<RemoveEnvironmentRoute>()(
  "settings/ConnectionsSettings/RemoveEnvironmentRoute",
  {
    args: { environmentId: EnvironmentId, routeId: Schema.String },
    success: Schema.Void,
    error: ConnectionActionError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, routeId }) =>
        environments
          .removeRoute(environmentId, routeId)
          .pipe(Effect.asVoid, Effect.mapError(actionError));
    }),
  );
}

class ClipboardError extends Schema.TaggedError<ClipboardError>()("ClipboardError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not copy to the clipboard.";
  }
}

class CopyConnectionText extends Command.Service<CopyConnectionText>()(
  "settings/ConnectionsSettings/CopyConnectionText",
  { args: { text: Schema.String }, success: Schema.Void, error: ConnectionActionError },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }) =>
      Effect.tryPromise({
        try: () => navigator.clipboard.writeText(text),
        catch: (cause) => new ClipboardError({ cause }),
      }).pipe(Effect.mapError(actionError)),
    ),
  );
}

class LoadSessionGrants extends Command.Service<LoadSessionGrants>()(
  "settings/ConnectionsSettings/LoadSessionGrants",
  { args: { environmentId: EnvironmentId }, success: SessionGrantsResult },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments.sessionGrants(environmentId).pipe(
          Effect.map((grants) => ({ ...grants, failed: false })),
          Effect.orElseSucceed(() => ({ authenticated: false, scopes: [], failed: true })),
        );
    }),
  );
}

/** apps/web's EnvironmentIconMenu: `null` returns the icon to the detected machine kind. */
class SetEnvironmentIcon extends Command.Service<SetEnvironmentIcon>()(
  "settings/ConnectionsSettings/SetEnvironmentIcon",
  {
    args: { environmentId: EnvironmentId, icon: Schema.NullOr(EnvironmentMachineKind) },
    success: Schema.Void,
    error: ConnectionActionError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, icon }) =>
        environments.rpc(environmentId).client.pipe(
          Effect.flatMap((client) =>
            client[WS_METHODS.serverUpdateSettings]({ patch: { environmentIcon: icon } }),
          ),
          Effect.asVoid,
          Effect.mapError(
            (error) =>
              new ConnectionActionError({
                message: error instanceof Error ? error.message : String(error),
              }),
          ),
        );
    }),
  );
}

class SetPullRequestRouting extends Command.Service<SetPullRequestRouting>()(
  "settings/ConnectionsSettings/SetPullRequestRouting",
  {
    args: { environmentId: EnvironmentId, permission: PullRequestRoutingPermission },
    success: Schema.Void,
    error: ConnectionActionError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, permission }) =>
        environments
          .setPullRequestRouting(environmentId, permission)
          .pipe(Effect.asVoid, Effect.mapError(actionError));
    }),
  );
}

class UpdateLoadBalancing extends Command.Service<UpdateLoadBalancing>()(
  "settings/ConnectionsSettings/UpdateLoadBalancing",
  {
    args: {
      enabled: Schema.optional(Schema.Boolean),
      weights: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
    },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ enabled, weights }) =>
        api
          .updateClientSettings({
            ...(enabled === undefined ? {} : { loadBalancingEnabled: enabled }),
            ...(weights === undefined ? {} : { loadBalancingWeights: weights }),
          })
          .pipe(Effect.as(Component.noop));
    }),
  );
}

class UnlinkPeer extends Command.Service<UnlinkPeer>()("settings/ConnectionsSettings/UnlinkPeer", {
  args: { environmentId: EnvironmentId },
  success: Schema.Void,
  error: SettingsAgentsApi.SettingsAgentsError,
  invalidates: () => [AgentsPeerLinksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ environmentId }) => api.unlinkPeer(environmentId).pipe(Effect.asVoid);
    }),
  );
}

const ConfirmSubject = Schema.Union([
  Schema.TaggedStruct("RemoveRoute", { environmentId: EnvironmentId, routeId: Schema.String }),
  Schema.TaggedStruct("RemoveEnvironment", { environmentId: EnvironmentId }),
  Schema.TaggedStruct("ToggleLocalEnvironment", { enabled: Schema.Boolean }),
]);

const ConnectionsSettingsMessage = UiSchema.TaggedEnum({
  ChangedEnvironments: { environments: Schema.Array(Environments.EnvironmentEntry) },
  ReceivedPrimaryMachine: {
    machine: EnvironmentMachineKind,
    version: Schema.String,
    linksOffered: Schema.Boolean,
  },
  PressedMapNode: { id: Schema.String },
  PickedView: { view: EnvironmentsView },
  ChangedMapQuery: { value: Schema.String },
  PressedZoomIn: {},
  PressedZoomOut: {},
  PressedFitMap: {},
  PressedAddEnvironment: {},
  RequestedCloseAddDialog: {},
  ChangedAddHost: { value: Schema.String },
  ChangedAddCode: { value: Schema.String },
  PressedSubmitAdd: {},
  CompletedAdd: { error: Schema.NullOr(Schema.String) },
  PickedAddMode: { mode: AddMode },
  ChangedSshHost: { value: Schema.String },
  PickedSshHost: { value: Schema.String },
  RequestedOpenSshHosts: {},
  RequestedCloseSshHosts: {},
  ChangedSshUsername: { value: Schema.String },
  ChangedSshPort: { value: Schema.String },
  CompletedDiscoverSshHosts: { result: SshHostsResult },
  CompletedConnectSsh: { outcome: SshConnectOutcome },
  PressedToggleLocalEnvironment: {},
  PressedConfirmDialog: {},
  CancelledConfirmDialog: {},
  CompletedToggleLocalEnvironment: { error: Schema.NullOr(Schema.String) },
  RequestedOpenRowMenu: { environmentId: EnvironmentId },
  RequestedCloseRowMenu: {},
  PickedRowMenuItem: { environmentId: EnvironmentId, value: Schema.String },
  CompletedRemove: { error: Schema.NullOr(Schema.String) },
  ReceivedMachine: { environmentId: EnvironmentId, machine: SavedMachineSchema },
  PressedToggleRoutes: { environmentId: EnvironmentId },
  PressedTogglePermissions: { environmentId: EnvironmentId },
  PressedToggleDiagnosis: { environmentId: EnvironmentId },
  ReceivedGrants: { environmentId: EnvironmentId, grants: SessionGrantsResult },
  ToggledEnabled: { environmentId: EnvironmentId, enabled: Schema.Boolean },
  CompletedAction: { error: Schema.NullOr(Schema.String) },
  PressedRetry: { environmentId: EnvironmentId },
  PressedCopyDiagnostics: { text: Schema.String },
  CompletedCopy: { error: Schema.NullOr(Schema.String), title: Schema.String },
  PressedAddRoute: { environmentId: EnvironmentId, label: Schema.String },
  PressedRemoveRoute: {
    environmentId: EnvironmentId,
    routeId: Schema.String,
    question: Schema.String,
  },
  RequestedIconMenu: { environmentId: Schema.NullOr(EnvironmentId) },
  PickedIcon: { environmentId: EnvironmentId, value: Schema.String },
  Ticked: { now: Schema.Number },
  ReceivedLoadBalancing: {
    enabled: Schema.Boolean,
    weights: Schema.Record(Schema.String, Schema.Number),
  },
  ToggledLoadBalancing: { enabled: Schema.Boolean },
  PickedLoadPreference: { environmentId: EnvironmentId, weight: Schema.Number },
  ReceivedPullRequestRouting: {
    permissions: Schema.Record(Schema.String, PullRequestRoutingPermission),
  },
  PickedPullRequestRouting: {
    environmentId: EnvironmentId,
    permission: PullRequestRoutingPermission,
  },
  CompletedPullRequestRouting: { error: Schema.NullOr(Schema.String) },
  ToggledFold: { fold: Fold },
  PannedMap: { x: Schema.Number, y: Schema.Number },
  ZoomedMap: { factor: Schema.Number },
  BoxedMap: { ids: Schema.Array(Schema.String) },
  PressedMapEmpty: {},
  PressedMapDeselect: {},
  PressedClearTicked: {},
  ToggledMapHelp: { open: Schema.Boolean },
  PressedLinkEnvironment: {},
  RequestedCloseLinkDialog: {},
  ChangedLinkUrl: { value: Schema.String },
  ChangedLinkCode: { value: Schema.String },
  ChangedLinkAccess: { value: Schema.String },
  PressedSubmitLink: {},
  ReceivedLinkMachines: { machines: Schema.Array(LinkMachine) },
  ReceivedLinkMint: { environmentId: EnvironmentId, mintable: Schema.Boolean },
  RequestedOpenLinkMachineSelect: {},
  RequestedCloseLinkMachineSelect: {},
  PickedLinkMachine: { value: Schema.String },
  CompletedLinkToMachine: { label: Schema.String, outcome: LinkMachineOutcome },
  PressedForget: { environmentId: EnvironmentId },
  CompletedForget: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
  ReceivedConnectDiscovery: { discovery: ConnectDiscovery },
  ReceivedRelayManaged: { ids: Schema.Array(EnvironmentId) },
  ClosedT3ConnectRemoval: {},
  ConfirmedT3ConnectRemoval: {},
  PressedAddT3ConnectRoute: {},
  CompletedAddT3ConnectRoute: { label: Schema.String, outcome: ConnectOutcome },
  PressedRetryConnectDiscovery: {},
});
type Msg = typeof ConnectionsSettingsMessage.Type;
type H = Html.H<Msg>;

class AddEnvironment extends Command.Service<AddEnvironment>()("t3/AddEnvironment", {
  args: {
    address: Schema.String,
    pairingCode: Schema.String,
    expectedEnvironmentId: Schema.NullOr(EnvironmentId),
  },
  success: Schema.NullOr(Schema.String),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ address, pairingCode, expectedEnvironmentId }) =>
        environments
          .add({
            // A pasted pairing link carries its code; a bare address takes the code field.
            ...(pairingCode.length === 0
              ? { pairingUrl: address }
              : { host: address, pairingCode }),
            // A route joins the machine it names, and fails before spending the code otherwise.
            ...(expectedEnvironmentId === null ? {} : { expectedEnvironmentId }),
          })
          .pipe(
            Effect.as(null),
            Effect.catch((error) => Effect.succeed(error.message)),
          );
    }),
  );
}

class RemoveEnvironment extends Command.Service<RemoveEnvironment>()("t3/RemoveEnvironment", {
  args: { environmentId: EnvironmentId },
  success: Schema.NullOr(Schema.String),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments.remove(environmentId).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
    }),
  );
}

class RetrySavedEnvironment extends Command.Service<RetrySavedEnvironment>()(
  "t3/RetrySavedEnvironment",
  { args: { environmentId: EnvironmentId }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments.retry(environmentId).pipe(Effect.as(Component.noop));
    }),
  );
}

/**
 * apps/web's LocalEnvironmentSetting, once the page has confirmed: has the desktop app relaunch
 * with or without its own server. Null once the relaunch starts.
 */
class ToggleLocalEnvironment extends Command.Service<ToggleLocalEnvironment>()(
  "t3/ToggleLocalEnvironment",
  {
    args: { enabled: Schema.Boolean, fallbackError: Schema.String },
    success: Schema.NullOr(Schema.String),
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ enabled, fallbackError }) => {
      const bridge = desktopBridge;
      return bridge === undefined
        ? Effect.succeed(null)
        : Effect.tryPromise({
            try: () => bridge.setLocalEnvironmentEnabled(enabled),
            catch: (cause) => thrownErrorMessage(cause) ?? fallbackError,
          }).pipe(Effect.as(null), Effect.catch(Effect.succeed));
    }),
  );
}

// apps/web/src/components/settings/itemRows.ts.
const ITEM_ROW_INNER = "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between";

const isAccess = (value: string): value is AuthMcpClientAccess =>
  AGENTS_ACCESS_LEVELS.some((level) => level.access === value);

/** apps/web's AddEnvironmentDialog: a remote link, or (in the desktop app) an SSH host. */
const AddEnvironmentDialog = (
  h: H,
  draft: typeof SavedDraft.Type,
  adding: boolean,
  error: string | null,
  /** The route target is on the T3 Connect account and has no T3 Connect route yet. */
  relayRouteOffer: boolean,
  ssh: {
    /** Discovered hosts not saved yet; null while the first read runs. */
    readonly hosts: ReadonlyArray<DesktopDiscoveredSshHost> | null;
    readonly error: string | null;
  },
  m: M,
) => {
  const modeCard = (
    mode: typeof AddMode.Type,
    title: string,
    description: string,
    icon: typeof Terminal,
  ) => {
    const selected = draft.mode === mode;
    return h.button
      .attr("type", "button")
      .attr("aria-pressed", selected ? "true" : "false")
      .attr("disabled", adding ? "" : undefined)
      .class(
        "group flex min-h-24 items-start gap-3 rounded-lg border p-4 text-left",
        selected ? "border-primary/50 bg-primary/5" : "border-border/60 hover:bg-muted/40",
      )
      .on("click", () => ConnectionsSettingsMessage.PickedAddMode({ mode }))
      .children(
        h.span
          .class(
            "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border",
            selected
              ? "border-primary/30 bg-primary/10 text-primary"
              : "border-border/70 bg-background text-muted-foreground group-hover:text-foreground",
          )
          .children(LucideIcon(h, icon, { size: 16 })),
        h.span
          .class("min-w-0")
          .children(
            h.span.class("block text-sm font-medium text-foreground").children(title),
            h.span
              .class("mt-1 block text-xs leading-relaxed text-muted-foreground")
              .children(description),
          ),
      );
  };
  const submitButton = Button(h, {
    variant: "outline",
    disabled: adding,
    onPress: ConnectionsSettingsMessage.PressedSubmitAdd(),
  })
    .class("w-full")
    .children(
      LucideIcon(h, Plus, { size: 14 }),
      adding
        ? m(msg("Adding…"))
        : draft.routeTarget === null
          ? m(msg("Add environment"))
          : m(msg("Add route")),
    );
  const remoteBody = h.div.class("space-y-4").children(
    relayRouteOffer
      ? h.div
          .class(
            "flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2",
          )
          .children(
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                m(msg("This machine is on your T3 Connect account. Use it as a fallback route.")),
              ),
            Button(h, {
              size: "xs",
              variant: "outline",
              disabled: adding,
              onPress: ConnectionsSettingsMessage.PressedAddT3ConnectRoute(),
            }).children(m(msg("Add T3 Connect"))),
          )
      : null,
    h.div.class("space-y-3").children(
      h.div.class("grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]").children(
        h.label.class("block").children(
          h.span.class("mb-1.5 block text-xs font-medium text-foreground").children(m(msg("Host"))),
          Input(h, {
            value: draft.host,
            disabled: adding,
            onUpdate: (value) => ConnectionsSettingsMessage.ChangedAddHost({ value }),
          })
            .attr("placeholder", "backend.example.com")
            .attr("spellcheck", "false"),
        ),
        h.label.class("block").children(
          h.span
            .class("mb-1.5 block text-xs font-medium text-foreground")
            .children(m(msg("Pairing code"))),
          Input(h, {
            value: draft.pairingCode,
            disabled: adding,
            onUpdate: (value) => ConnectionsSettingsMessage.ChangedAddCode({ value }),
          })
            .attr("placeholder", m(msg("PAIRCODE")))
            .attr("spellcheck", "false"),
        ),
      ),
      h.div.children(
        h.span
          .class("mt-1 block text-2xs text-muted-foreground")
          .children(m(msg("Paste a full pairing URL here to fill both fields automatically."))),
      ),
    ),
    error ? h.p.class("text-xs text-destructive").children(error) : null,
    submitButton,
  );
  const hosts = ssh.hosts === null ? [] : filterDiscoveredSshHosts(ssh.hosts, draft.sshHost);
  const items = hosts.map((host) => {
    const value = sshHostSuggestionValue(host);
    return { value, label: value };
  });
  const hasSuggestions = ssh.hosts === null || ssh.hosts.length > 0;
  const sshBody = h.div.class("space-y-3").children(
    h.div.class("block").children(
      h.span
        .class("mb-1.5 block text-xs font-medium text-foreground")
        .children(m(msg("SSH host or alias"))),
      Autocomplete.Root(h, {
        key: "ssh-host",
        props: {
          open: draft.sshHostsOpen && hasSuggestions,
          value: draft.sshHost,
          items,
          filter: "none",
          mode: "none",
          openOnInputClick: true,
          disabled: adding,
        },
        onEmit: (event) => {
          switch (event._tag) {
            case "RequestedOpen":
              return ConnectionsSettingsMessage.RequestedOpenSshHosts();
            case "RequestedClose":
              return ConnectionsSettingsMessage.RequestedCloseSshHosts();
            case "Updated":
              return event.reason === "item-press"
                ? ConnectionsSettingsMessage.PickedSshHost({ value: event.value })
                : ConnectionsSettingsMessage.ChangedSshHost({ value: event.value });
            default:
              return undefined;
          }
        },
        view: (autocomplete) =>
          h.div.class("contents").children(
            Autocomplete.Input(h, autocomplete, {
              label: m(msg("SSH host or alias")),
              placeholder: m(msg("Search hosts or type devbox")),
              resolve: m,
            }),
            Autocomplete.Content(h, autocomplete, {
              empty:
                ssh.hosts === null
                  ? m(msg("Loading hosts…"))
                  : m(msg`No hosts match "${{ query: draft.sshHost.trim() }}".`),
              children: hosts.map((host) => {
                const value = sshHostSuggestionValue(host);
                const address = formatSshTarget(host);
                return autocomplete
                  .item({
                    element: h.div.class(
                      "flex h-8 min-h-8 cursor-pointer select-none items-center gap-2 whitespace-nowrap rounded-sm px-2 text-sm text-foreground outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground",
                    ),
                    value,
                  })
                  .key(`${host.alias}:${host.hostname}:${host.port ?? ""}`)
                  .children(
                    h.span.class("min-w-0 truncate font-medium").children(host.alias),
                    address === host.alias
                      ? h.span.class("flex-1")
                      : h.span
                          .class("min-w-0 flex-1 truncate text-xs text-muted-foreground")
                          .children(address),
                  );
              }),
            }),
          ),
      }),
    ),
    h.div.class("grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]").children(
      h.label.class("block").children(
        h.span
          .class("mb-1.5 block text-xs font-medium text-foreground")
          .children(m(msg("Username"))),
        Input(h, {
          value: draft.sshUsername,
          disabled: adding,
          onUpdate: (value) => ConnectionsSettingsMessage.ChangedSshUsername({ value }),
        })
          .attr("placeholder", "root")
          .attr("spellcheck", "false"),
      ),
      h.label.class("block").children(
        h.span.class("mb-1.5 block text-xs font-medium text-foreground").children(m(msg("Port"))),
        Input(h, {
          value: draft.sshPort,
          disabled: adding,
          onUpdate: (value) => ConnectionsSettingsMessage.ChangedSshPort({ value }),
        })
          .attr("placeholder", "22")
          .attr("inputmode", "numeric")
          .attr("spellcheck", "false"),
      ),
    ),
    error || ssh.error
      ? Alert(h, { variant: "error" }).children(AlertDescription(h).children(error ?? ssh.error))
      : null,
    submitButton,
  );
  return Dialog.Root(h, {
    key: "add-environment",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => ConnectionsSettingsMessage.RequestedCloseAddDialog(),
    }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "3xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              draft.routeTarget === null
                ? m(msg("Add Environment"))
                : m(msg`Add a route to ${{ environment: draft.routeTarget.label }}`),
            ),
            Dialog.Description(h, dialog).children(
              draft.routeTarget === null
                ? m(msg("Pair another environment to this client."))
                : m(
                    msg(
                      "Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.",
                    ),
                  ),
            ),
          ),
          Dialog.Panel(h).children(
            h.div
              .class("space-y-4")
              .children(
                h.div
                  .class("grid gap-3 sm:grid-cols-2")
                  .children(
                    modeCard(
                      "remote",
                      m(msg("Remote link")),
                      m(msg("Enter a backend host and pairing code.")),
                      ChevronsLeftRightEllipsis,
                    ),
                    isElectron
                      ? modeCard(
                          "ssh",
                          SSH_PROTOCOL_NAME,
                          m(msg("Use local SSH config, agent, and tunnels for the backend.")),
                          Terminal,
                        )
                      : null,
                  ),
                draft.mode === "ssh" ? sshBody : remoteBody,
              ),
          ),
        ],
      }),
  });
};

/** What the link dialog can do with the current pick (apps/web's LinkEnvironmentDialog). */
function linkPlan(
  draft: typeof LinkDraft.Type,
  machines: ReadonlyArray<LinkMachine>,
  mintable: Readonly<Record<string, boolean>>,
) {
  // With no other machines known, only an address is left.
  const selected = draft.choice ?? (machines.length === 0 ? ANOTHER_ADDRESS : null);
  const machine = machines.find((candidate) => candidate.environmentId === selected) ?? null;
  // A picked machine that left the list has no address here either.
  const needsAddress = selected !== null && (machine === null || machine.urls.length === 0);
  // Only for this app's own addresses: anything can answer as that machine at a typed one.
  const canMint =
    machine !== null &&
    !needsAddress &&
    mintable[machine.environmentId] === true &&
    !draft.mintFailed.includes(machine.environmentId);
  const ready =
    selected !== null &&
    (!needsAddress || draft.url.trim().length > 0) &&
    (canMint || draft.pairingCode.trim().length > 0);
  return { selected, machine, needsAddress, canMint, ready };
}

const T3_CONNECT_NAME = "T3 Connect";

/** apps/web's LinkMachineBadge: linked already, or how this app knows a machine it is not on. */
const LinkMachineBadge = (h: H, machine: LinkMachine, linked: boolean, m: M) =>
  linked
    ? Badge(h, { variant: "success", size: "sm" }).children(m(msg("Linked")))
    : machine.connected
      ? null
      : Badge(h, { variant: "outline", size: "sm" }).children(
          machine.connectOnly ? T3_CONNECT_NAME : m(msg("Not connected")),
        );

/** apps/web's LinkMachineSelect: the user's other machines, then an address. */
const LinkMachineSelect = (
  h: H,
  draft: typeof LinkDraft.Type,
  selected: string | null,
  machines: ReadonlyArray<LinkMachine>,
  linkedIds: ReadonlyArray<string>,
  disabled: boolean,
  m: M,
) => {
  const another = m(msg("Another address…"));
  const picked = machines.find((machine) => machine.environmentId === selected) ?? null;
  const items = [
    ...machines.map((machine) => ({
      value: machine.environmentId as string,
      label: machine.label,
    })),
    { value: ANOTHER_ADDRESS, label: another },
  ];
  return h.div.class("space-y-1.5").children(
    h.span.class("block text-xs font-medium text-foreground").children(m(msg("Machine"))),
    Select.Root(h, {
      key: "link-machine",
      props: {
        open: draft.selectOpen,
        items,
        value: selected ?? undefined,
        disabled,
        alignItemWithTrigger: false,
      },
      onEmit: Select.events(h, {
        onOpen: () => ConnectionsSettingsMessage.RequestedOpenLinkMachineSelect(),
        onClose: () => ConnectionsSettingsMessage.RequestedCloseLinkMachineSelect(),
        onPick: (value) => ConnectionsSettingsMessage.PickedLinkMachine({ value }),
      }),
      view: (select) =>
        h.div.class("contents").children(
          Select.Trigger(h, select, {
            icon:
              picked === null
                ? null
                : MachineIcon(h, picked.machine).attr("class", "size-4 shrink-0 opacity-80"),
          })
            .attr("aria-label", m(msg("Machine")))
            .children(
              selected === null
                ? h.span.class("sr-only").children(m(msg("Choose a machine")))
                : null,
            ),
          Select.Content(h, select, {
            children: [
              ...machines.map((machine) =>
                Select.Item(h, select, {
                  value: machine.environmentId,
                  label: machine.label,
                  icon: MachineIcon(h, machine.machine).attr("class", "size-4 shrink-0 opacity-80"),
                })
                  .key(machine.environmentId)
                  .children(
                    LinkMachineBadge(h, machine, linkedIds.includes(machine.environmentId), m),
                  ),
              ),
              Select.Item(h, select, { value: ANOTHER_ADDRESS, label: another }).key(
                ANOTHER_ADDRESS,
              ),
            ],
          }),
        ),
    }),
  );
};

/** apps/web's LinkAddressWarning: where a typed address leads, and that the code goes there. */
const LinkAddressWarning = (h: H, address: string, m: M) =>
  Alert(h, { variant: "warning", size: "lg" }).children(
    AlertLayout(h, {
      content: [
        AlertTitle(h).children(m(msg("Check this address"))),
        AlertDescription(h).children(
          m(
            msg(
              "This app cannot confirm it is one of your machines. The pairing code you paste is sent there.",
            ),
          ),
          h.span.class("block break-all").children(linkDestination(address)),
        ),
      ],
    }),
  );

const LinkDialog = (
  h: H,
  draft: typeof LinkDraft.Type,
  linking: boolean,
  context: {
    readonly machines: ReadonlyArray<LinkMachine>;
    readonly mintable: Readonly<Record<string, boolean>>;
    readonly linkedIds: ReadonlyArray<string>;
    readonly sourceLabel: string | null;
  },
  m: M,
) => {
  const plan = linkPlan(draft, context.machines, context.mintable);
  const { machine, selected, needsAddress, canMint } = plan;
  const source = context.sourceLabel;
  return Dialog.Root(h, {
    key: "link-environment",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => ConnectionsSettingsMessage.RequestedCloseLinkDialog(),
    }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              source === null
                ? m(msg("Link an environment"))
                : machine === null
                  ? m(msg`Link ${{ label: source }} to another machine`)
                  : m(msg`Link ${{ source }} to ${{ target: machine.label }}`),
            ),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Agents here can then launch, message and wait on threads there. It appears under Authorized clients in that environment's Sharing & access, where it can be revoked.",
                ),
              ),
            ),
          ),
          Dialog.Panel(h).children(
            context.machines.length > 0
              ? LinkMachineSelect(
                  h,
                  draft,
                  selected,
                  context.machines,
                  context.linkedIds,
                  linking,
                  m,
                )
              : null,
            machine !== null && context.linkedIds.includes(machine.environmentId)
              ? h.p
                  .class("text-xs text-muted-foreground")
                  .children(
                    m(msg("Already linked. Linking again renews it with the access you pick.")),
                  )
              : null,
            needsAddress
              ? h.label.class("block space-y-1.5").children(
                  h.span
                    .class("block text-xs font-medium text-foreground")
                    .children(m(msg("Address"))),
                  Input(h, {
                    value: draft.url,
                    disabled: linking,
                    onUpdate: (value) => ConnectionsSettingsMessage.ChangedLinkUrl({ value }),
                  })
                    .attr("placeholder", "https://box.example.ts.net")
                    .attr("spellcheck", "false"),
                  machine === null
                    ? null
                    : h.span
                        .class("block text-xs text-muted-foreground")
                        .children(
                          m(
                            msg`This app has no address for ${{ label: machine.label }} that another machine can reach. Enter its https or Tailscale address.`,
                          ),
                        ),
                )
              : null,
            needsAddress && draft.url.trim().length > 0
              ? LinkAddressWarning(h, draft.url, m)
              : null,
            selected === null || canMint
              ? null
              : h.label.class("block space-y-1.5").children(
                  h.span
                    .class("block text-xs font-medium text-foreground")
                    .children(m(msg("Pairing code"))),
                  Input(h, {
                    value: draft.pairingCode,
                    monospace: true,
                    disabled: linking,
                    onUpdate: (value) => ConnectionsSettingsMessage.ChangedLinkCode({ value }),
                  })
                    .attr(
                      "placeholder",
                      machine === null
                        ? m(msg("From Sharing & access there, or t3 pair"))
                        : m(msg("Paste the code")),
                    )
                    .attr("autocomplete", "one-time-code")
                    .attr("spellcheck", "false"),
                  machine === null
                    ? null
                    : h.span
                        .class("block text-xs text-muted-foreground")
                        .children(
                          m(
                            msg`Create a link on ${{ label: machine.label }}: Settings → Sharing & access → Authorized clients → Create link, then paste its code here.`,
                          ),
                        ),
                ),
            h.label.class("block").children(
              h.span
                .class("mb-1.5 block text-xs font-medium text-foreground")
                .children(m(msg({ context: "access level" })`Access`)),
              NativeSelect(h, {
                label: m(msg({ context: "access level" })`Access`),
                value: draft.access,
                options: AGENTS_ACCESS_LEVELS.map((level) => ({
                  value: level.access,
                  label: m(level.label),
                })),
                onChange: (value) => ConnectionsSettingsMessage.ChangedLinkAccess({ value }),
              }),
              h.span
                .class("mt-1 block text-xs text-muted-foreground")
                .children(
                  m(
                    AGENTS_ACCESS_LEVELS.find((level) => level.access === draft.access)
                      ?.description ?? "",
                  ),
                ),
            ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "outline",
              disabled: linking,
              onPress: ConnectionsSettingsMessage.RequestedCloseLinkDialog(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: linking || !plan.ready,
              onPress: ConnectionsSettingsMessage.PressedSubmitLink(),
            }).children(
              linking
                ? m(msg("Linking…"))
                : m(msg({ context: "verb, links an environment" })`Link`),
            ),
          ),
        ],
      }),
  });
};

const LinkedRow = (h: H, link: AgentsPeerLink, forgetting: boolean, m: M) => {
  const status =
    link.status === "expired"
      ? m(msg("Expired. Link it again with a new pairing code."))
      : link.status === "unreachable"
        ? (link.lastError ?? m(msg("Not answering right now.")))
        : m(msg("Reachable"));
  return h.div
    .key(link.environmentId)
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
                  `status:${link.environmentId}`,
                  link.status === "reachable"
                    ? "bg-success"
                    : link.status === "expired"
                      ? "bg-destructive"
                      : "bg-muted-foreground/30",
                  status,
                ),
                h.h3.class("text-sm font-medium text-foreground").children(link.label),
              ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(`${accessLevelLabel(link.access, m)} · ${status}`),
            h.p.class("truncate text-xs text-muted-foreground/80").children(link.urls.join(", ")),
          ),
        h.div.class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end").children(
          Button(h, {
            size: "xs",
            variant: "destructive-outline",
            disabled: forgetting,
            onPress: ConnectionsSettingsMessage.PressedForget({
              environmentId: link.environmentId,
            }),
          })
            .attr("aria-label", m(msg`Forget ${{ name: link.label }}`))
            .children(forgetting ? m(msg("Forgetting…")) : m(msg("Forget"))),
        ),
      ),
    );
};

const ViewSwitch = (h: H, view: typeof EnvironmentsView.Type, m: M) =>
  SegmentedControl(h, {
    key: "environments-view",
    label: m(msg("Show environments as")),
    value: view,
    options: [
      {
        value: "map",
        label: m(msg({ context: "view switch: show machines as a diagram" })`Map`),
      },
      { value: "list", label: m(msg({ context: "view switch: show items as a list" })`List`) },
    ],
    onChange: (picked) => ConnectionsSettingsMessage.PickedView({ view: picked }),
  });

const peerLinkSummary = (
  offered: boolean,
  result: AsyncResult.AsyncResult<
    ReadonlyArray<AgentsPeerLink>,
    SettingsAgentsApi.SettingsAgentsError
  >,
): PeerLinkSummary =>
  !offered
    ? { _tag: "off" }
    : AsyncResult.isSuccess(result)
      ? {
          _tag: "loaded",
          count: result.value.length,
          targets: result.value.map((link) => link.environmentId),
        }
      : AsyncResult.isFailure(result)
        ? { _tag: "error" }
        : { _tag: "loading" };

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;

/**
 * apps/web's isDesktopLocalConnectionTarget, by address: the desktop's secondary local backends
 * (WSL) are registered from these bootstraps and belong to this device, not the saved list.
 */
function readDesktopLocalAddresses(): Array<string> {
  if (desktopBridge === undefined) return [];
  try {
    return desktopBridge
      .getLocalEnvironmentBootstraps()
      .flatMap((bootstrap) =>
        bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID || bootstrap.httpBaseUrl === null
          ? []
          : [bootstrap.httpBaseUrl],
      );
  } catch {
    return [];
  }
}

const sameAddress = (a: string, b: string) => {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return a === b;
  }
};

const emptyAddDraft = (routeTarget: (typeof SavedDraft.Type)["routeTarget"]) => ({
  mode: "remote" as const,
  host: "",
  pairingCode: "",
  sshHost: "",
  sshUsername: "",
  sshPort: "",
  sshHostsOpen: false,
  routeTarget,
});

/** apps/web's unsavedDiscoveredSshHosts: an SSH route's address is its host alias. */
function unsavedSshHosts(
  hosts: ReadonlyArray<DesktopDiscoveredSshHost>,
  environments: ReadonlyArray<Environments.EnvironmentEntry>,
): ReadonlyArray<DesktopDiscoveredSshHost> {
  const saved = new Set(
    environments.flatMap((env) => (env.routes ?? []).flatMap((route) => route.address ?? [])),
  );
  return hosts.filter(
    (host) =>
      !saved.has(host.alias) && (host.source === "ssh-config" || !saved.has(formatSshTarget(host))),
  );
}

const toggled = (list: ReadonlyArray<string>, id: string) =>
  list.includes(id) ? list.filter((value) => value !== id) : [...list, id];

export const ConnectionsSettings = Html.component({
  name: "ConnectionsSettings",
  props: SettingsSectionProps,
  model: Schema.Struct({
    environments: Schema.Array(Environments.EnvironmentEntry),
    primaryMachine: EnvironmentMachineKind,
    primaryVersion: Schema.NullOr(Schema.String),
    /** The map node whose details show: "client" for this browser, or an environment id. */
    mapSelection: Schema.NullOr(Schema.String),
    linksOffered: Schema.Boolean,
    view: EnvironmentsView,
    mapQuery: Schema.String,
    zoom: Schema.Number,
    addDraft: Schema.NullOr(SavedDraft),
    adding: Schema.Boolean,
    addError: Schema.NullOr(Schema.String),
    /** The desktop's discovered SSH hosts; null while the first read runs. */
    sshHosts: Schema.NullOr(Schema.Array(DesktopDiscoveredSshHostSchema)),
    sshHostsError: Schema.NullOr(Schema.String),
    /** The desktop app's own server, as it started; a change relaunches the app. */
    localEnvironmentEnabled: Schema.Boolean,
    togglingLocalEnvironment: Schema.Boolean,
    /** Addresses of the desktop's other local backends, such as WSL, listed as this device's. */
    desktopLocalAddresses: Schema.Array(Schema.String),
    rowMenu: Schema.NullOr(Schema.String),
    iconMenu: Schema.NullOr(Schema.String),
    machines: Schema.Record(Schema.String, SavedMachineSchema),
    routesOpen: Schema.Array(Schema.String),
    permissionsOpen: Schema.Array(Schema.String),
    diagnosisOpen: Schema.Array(Schema.String),
    /** Each asked-for session's grants; null while loading. */
    grants: Schema.Record(Schema.String, Schema.NullOr(SessionGrantsResult)),
    busy: Schema.NullOr(Schema.String),
    now: Schema.Number,
    loadBalancingEnabled: Schema.Boolean,
    loadBalancingWeights: Schema.Record(Schema.String, Schema.Number),
    pullRequestRouting: Schema.Record(Schema.String, PullRequestRoutingPermission),
    savingRouting: Schema.Boolean,
    folds: Schema.Array(Fold),
    panX: Schema.Number,
    panY: Schema.Number,
    ticked: Schema.Array(Schema.String),
    helpOpen: Schema.Boolean,
    linkDraft: Schema.NullOr(LinkDraft),
    linking: Schema.Boolean,
    forgetting: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
    /** T3 Connect's machines for the account; null until listed or without Connect. */
    connectDiscovery: Schema.NullOr(ConnectDiscovery),
    /** The machines the link dialog offers, read as it opens. */
    linkMachines: Schema.Array(LinkMachine),
    /** Per machine: whether this client may mint the link code there itself. */
    linkMintable: Schema.Record(Schema.String, Schema.Boolean),
    /** Saved environments with a T3 Connect route. */
    relayManaged: Schema.Array(EnvironmentId),
    /** A T3 Connect environment whose removal waits for the account dialog. */
    pendingT3ConnectRemoval: Schema.NullOr(
      Schema.Struct({ environmentId: EnvironmentId, label: Schema.String }),
    ),
    /** A route removal or local-environment relaunch waiting on the confirm dialog. */
    confirming: ConfirmDialog.State(ConfirmSubject),
  }),
  message: ConnectionsSettingsMessage,
  reads: { i18n: I18n },
  queries: {
    peerLinks: {
      query: GetAgentsPeerLinks,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
  restore: (model) => ({
    ...model,
    adding: false,
    togglingLocalEnvironment: false,
    linking: false,
    forgetting: null,
    pendingT3ConnectRemoval: null,
    rowMenu: null,
    iconMenu: null,
    busy: null,
    savingRouting: false,
    helpOpen: false,
    confirming: null,
  }),
})
  .make({
    init: () => ({
      environments: [],
      primaryMachine: "server",
      primaryVersion: null,
      mapSelection: null,
      linksOffered: false,
      view: "map",
      mapQuery: "",
      zoom: 1,
      addDraft: null,
      adding: false,
      addError: null,
      sshHosts: null,
      sshHostsError: null,
      localEnvironmentEnabled: desktopBridge?.getLocalEnvironmentEnabled() !== false,
      togglingLocalEnvironment: false,
      desktopLocalAddresses: readDesktopLocalAddresses(),
      rowMenu: null,
      iconMenu: null,
      machines: {},
      routesOpen: [],
      permissionsOpen: [],
      diagnosisOpen: [],
      grants: {},
      busy: null,
      now: 0,
      loadBalancingEnabled: false,
      loadBalancingWeights: {},
      pullRequestRouting: {},
      savingRouting: false,
      folds: [],
      panX: 0,
      panY: 0,
      ticked: [],
      helpOpen: false,
      linkDraft: null,
      linking: false,
      forgetting: null,
      error: null,
      connectDiscovery: null,
      linkMachines: [],
      linkMintable: {},
      relayManaged: [],
      pendingT3ConnectRemoval: null,
      confirming: null,
    }),
    subscriptions: ({ model }) => [
      ...(hasCloudPublicConfig()
        ? [
            connectDiscoverySubscription("connect-discovery", (discovery) =>
              ConnectionsSettingsMessage.ReceivedConnectDiscovery({ discovery }),
            ),
            relayManagedSubscription("relay-managed", (ids) =>
              ConnectionsSettingsMessage.ReceivedRelayManaged({ ids: [...ids] }),
            ),
            // The list's own rows ask on mount; the map asks once as apps/web's map does.
            model.view === "map" ? refreshDiscoveryOnMount("connect-map-discovery") : null,
          ]
        : []),
      ...model.environments
        .filter((env) => !env.primary && env.phase === "connected")
        .map((env) =>
          Subscription.make(`machine:${env.environmentId}`, env.environmentId, (environmentId) =>
            savedMachine(environmentId).pipe(
              Stream.map(({ machine, detected, version }) =>
                ConnectionsSettingsMessage.ReceivedMachine({
                  environmentId,
                  machine: { machine, detected, version },
                }),
              ),
            ),
          ),
        ),
      // Ticks only while a retry is scheduled and a row shows its countdown.
      model.environments.some((env) => !env.primary && (env.retryAt ?? null) !== null) &&
        Subscription.make(
          "retry-clock",
          Stream.fromSchedule(Schedule.spaced("1 second")).pipe(
            Stream.mapEffect(() => Clock.currentTimeMillis),
            Stream.map((now) => ConnectionsSettingsMessage.Ticked({ now })),
          ),
        ),
      Subscription.make(
        "load-balancing",
        loadBalancingSettings.pipe(
          Stream.map((settings) =>
            ConnectionsSettingsMessage.ReceivedLoadBalancing({
              enabled: settings.enabled,
              weights: { ...settings.weights },
            }),
          ),
        ),
      ),
      Subscription.make(
        "pull-request-routing",
        Stream.unwrap(
          Effect.map(Effect.service(Environments.Environments), (environments) =>
            environments.pullRequestRouting.pipe(
              Stream.map((permissions) =>
                ConnectionsSettingsMessage.ReceivedPullRequestRouting({
                  permissions: Object.fromEntries(permissions),
                }),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "environments",
        Stream.unwrap(
          Effect.map(Effect.service(Environments.Environments), (environments) =>
            environments.entries.pipe(
              Stream.map((entries) =>
                ConnectionsSettingsMessage.ChangedEnvironments({ environments: [...entries] }),
              ),
            ),
          ),
        ),
      ),
      Subscription.make(
        "primary-machine",
        Stream.unwrap(
          Effect.map(Effect.service(ServerConfig.ServerConfig), (service) =>
            service.config.pipe(
              Stream.map((config) =>
                ConnectionsSettingsMessage.ReceivedPrimaryMachine({
                  machine: resolveEnvironmentMachineKind(config),
                  version: config.environment.serverVersion,
                  linksOffered: offersLinkedEnvironments(config),
                }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
    ],
    update: {
      ChangedEnvironments: ($, { environments }) =>
        $.evolve({ environments, desktopLocalAddresses: readDesktopLocalAddresses() }),
      ReceivedPrimaryMachine: ($, { machine, version, linksOffered }) =>
        $.evolve({ primaryMachine: machine, primaryVersion: version, linksOffered }),
      PressedMapNode: ($, { id }) =>
        $.evolve({ mapSelection: (selected) => (selected === id ? null : id), ticked: [] }),
      PickedView: ($, { view }) => $.evolve({ view }),
      ChangedMapQuery: ($, { value }) => $.evolve({ mapQuery: value }),
      PressedZoomIn: ($) => $.evolve({ zoom: (zoom) => Math.min(MAX_ZOOM, zoom * 1.25) }),
      PressedZoomOut: ($) => $.evolve({ zoom: (zoom) => Math.max(MIN_ZOOM, zoom / 1.25) }),
      PressedFitMap: ($) => $.evolve({ zoom: 1, panX: 0, panY: 0 }),
      PressedAddEnvironment: ($) => $.evolve({ addDraft: emptyAddDraft(null), addError: null }),
      RequestedCloseAddDialog: ($) =>
        $.model.adding ? $.model : $.evolve({ addDraft: null, addError: null }),
      ChangedAddHost: ($, { value }) => {
        // A pasted pairing link fills both fields, as apps/web does.
        const parsed = parsePairingUrlFields(value);
        return $.evolve({
          addDraft: (draft) =>
            draft === null
              ? null
              : parsed === null
                ? { ...draft, host: value }
                : { ...draft, host: parsed.host, pairingCode: parsed.pairingCode },
          addError: null,
        });
      },
      ChangedAddCode: ($, { value }) =>
        $.evolve({
          addDraft: (draft) => (draft === null ? null : { ...draft, pairingCode: value }),
          addError: null,
        }),
      PressedSubmitAdd: ($) => {
        const draft = $.model.addDraft;
        if (draft === null || $.model.adding) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        if (draft.mode === "ssh") {
          const parsed = parseManualSshTarget(
            { host: draft.sshHost, username: draft.sshUsername, port: draft.sshPort },
            m,
          );
          if ("error" in parsed) return $.evolve({ addError: parsed.error });
          return $.evolve({
            adding: true,
            addError: null,
            addDraft: { ...draft, sshHostsOpen: false },
          }).run(
            ConnectSshEnvironment.make({
              target: parsed.target,
              resolveAlias: false,
              expectedEnvironmentId: draft.routeTarget?.environmentId ?? null,
            }).pipe(
              Command.map((outcome) => ConnectionsSettingsMessage.CompletedConnectSsh({ outcome })),
            ),
          );
        }
        // apps/web's parseRemotePairingFields: a full pairing URL in Host carries its own code.
        const pasted = parsePairingUrlFields(draft.host);
        const host = pasted?.host ?? draft.host.trim();
        const pairingCode = pasted?.pairingCode ?? draft.pairingCode.trim();
        if (host.length === 0) return $.evolve({ addError: m(msg("Enter a backend host.")) });
        if (pairingCode.length === 0) {
          return $.evolve({ addError: m(msg("Enter a pairing code.")) });
        }
        return $.evolve({ adding: true, addError: null }).run(
          AddEnvironment.make({
            address: host,
            pairingCode,
            expectedEnvironmentId: draft.routeTarget?.environmentId ?? null,
          }).pipe(Command.map((error) => ConnectionsSettingsMessage.CompletedAdd({ error }))),
        );
      },
      CompletedAdd: ($, { error }) => {
        if (error !== null) return $.evolve({ adding: false, addError: error });
        const m = messagesFor($.reads.i18n.locale);
        const target = $.model.addDraft?.routeTarget ?? null;
        return $.evolve({ adding: false, addDraft: null }).send(
          Toast.Owner,
          Toast.add({
            id: "environment-added",
            variant: "success",
            title: target === null ? m(msg("Backend added")) : m(msg("Route added")),
            description:
              target === null
                ? m(msg("The environment is saved and will reconnect on app startup."))
                : m(msg`${{ environment: target.label }} now has another way to connect.`),
          }),
        );
      },
      PickedAddMode: ($, { mode }) => {
        const draft = $.model.addDraft;
        if (draft === null || $.model.adding || draft.mode === mode) return $.model;
        const next = $.evolve({ addDraft: { ...draft, mode }, addError: null });
        // Each visit rereads the SSH config; the last hosts stay listed meanwhile.
        return mode === "ssh"
          ? next.run(
              DiscoverSshHosts.make().pipe(
                Command.map((result) =>
                  ConnectionsSettingsMessage.CompletedDiscoverSshHosts({ result }),
                ),
              ),
            )
          : next;
      },
      CompletedDiscoverSshHosts: ($, { result }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          sshHosts: result.error === null ? result.hosts : ($.model.sshHosts ?? []),
          sshHostsError: result.error === null ? null : resolveMarkedText(result.error, m),
        });
      },
      ChangedSshHost: ($, { value }) =>
        $.evolve({
          addDraft: (draft) => (draft === null ? null : { ...draft, sshHost: value }),
          addError: null,
        }),
      RequestedOpenSshHosts: ($) =>
        $.evolve({
          addDraft: (draft) => (draft === null ? null : { ...draft, sshHostsOpen: true }),
        }),
      RequestedCloseSshHosts: ($) =>
        $.evolve({
          addDraft: (draft) => (draft === null ? null : { ...draft, sshHostsOpen: false }),
        }),
      ChangedSshUsername: ($, { value }) =>
        $.evolve({
          addDraft: (draft) => (draft === null ? null : { ...draft, sshUsername: value }),
        }),
      ChangedSshPort: ($, { value }) =>
        $.evolve({
          addDraft: (draft) => (draft === null ? null : { ...draft, sshPort: value }),
        }),
      PickedSshHost: ($, { value }) => {
        const draft = $.model.addDraft;
        const host = ($.model.sshHosts ?? []).find(
          (candidate) => sshHostSuggestionValue(candidate) === value,
        );
        if (draft === null || host === undefined || $.model.adding) return $.model;
        return $.evolve({
          adding: true,
          addError: null,
          addDraft: { ...draft, sshHost: host.alias, sshHostsOpen: false },
        }).run(
          ConnectSshEnvironment.make({
            target: host,
            resolveAlias: true,
            expectedEnvironmentId: draft.routeTarget?.environmentId ?? null,
          }).pipe(
            Command.map((outcome) => ConnectionsSettingsMessage.CompletedConnectSsh({ outcome })),
          ),
        );
      },
      CompletedConnectSsh: ($, { outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        const draft = $.model.addDraft;
        if (draft === null) return $.evolve({ adding: false });
        const resolved = outcome.target;
        if (outcome.error !== null) {
          return $.evolve({
            adding: false,
            addError: formatSshConnectionError(outcome.error, m),
            addDraft:
              resolved === null
                ? draft
                : {
                    ...draft,
                    sshUsername: resolved.username ?? draft.sshUsername,
                    sshPort: resolved.port === null ? draft.sshPort : String(resolved.port),
                  },
          });
        }
        const host = resolved?.alias ?? draft.sshHost.trim();
        const target = draft.routeTarget;
        return $.evolve({ adding: false, addDraft: null }).send(
          Toast.Owner,
          Toast.add({
            id: "environment-added",
            variant: "success",
            title: target === null ? m(msg("Environment connected")) : m(msg("Route added")),
            description:
              target === null
                ? m(msg`${{ host }} is ready over an SSH-managed tunnel.`)
                : m(msg`${{ environment: target.label }} can now be reached over SSH ${{ host }}.`),
          }),
        );
      },
      PressedToggleLocalEnvironment: ($) => {
        if ($.model.togglingLocalEnvironment) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        const enabled = $.model.localEnvironmentEnabled;
        const question = {
          title: enabled
            ? m(msg("Turn off local environment?"))
            : m(msg("Turn on local environment?")),
          description: enabled
            ? m(
                msg(
                  "T3 Code will restart without running a server on this computer. Any agents and terminals running here will stop, and other devices will no longer be able to connect to this computer. Your projects, history, and remote environments are unaffected.",
                ),
              )
            : m(msg("T3 Code will restart and start running a server on this computer again.")),
          confirmLabel: enabled ? m(msg("Restart and turn off")) : m(msg("Restart and turn on")),
          destructive: enabled,
        };
        return $.evolve({
          togglingLocalEnvironment: true,
          error: null,
          confirming: ConfirmDialog.opened(question, {
            _tag: "ToggleLocalEnvironment",
            enabled: !enabled,
          }),
        });
      },
      PressedConfirmDialog: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || !confirming.open) return $.model;
        const closed = $.evolve({ confirming: ConfirmDialog.closed });
        const subject = confirming.subject;
        if (subject._tag === "RemoveEnvironment") {
          return closed
            .evolve({ busy: subject.environmentId })
            .run(
              RemoveEnvironment.make({ environmentId: subject.environmentId }).pipe(
                Command.map((error) => ConnectionsSettingsMessage.CompletedRemove({ error })),
              ),
            );
        }
        if (subject._tag === "RemoveRoute") {
          return closed.run(
            RemoveEnvironmentRoute.make({
              environmentId: subject.environmentId,
              routeId: subject.routeId,
            }).pipe(actionResult((error) => ConnectionsSettingsMessage.CompletedAction({ error }))),
          );
        }
        const m = messagesFor($.reads.i18n.locale);
        return closed.run(
          ToggleLocalEnvironment.make({
            enabled: subject.enabled,
            fallbackError: m(msg("Couldn't change this setting.")),
          }).pipe(
            Command.map((error) =>
              ConnectionsSettingsMessage.CompletedToggleLocalEnvironment({ error }),
            ),
          ),
        );
      },
      CancelledConfirmDialog: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || !confirming.open) return $.model;
        return confirming.subject._tag !== "ToggleLocalEnvironment"
          ? $.evolve({ confirming: ConfirmDialog.closed, busy: null, error: null })
          : $.evolve({ confirming: ConfirmDialog.closed, togglingLocalEnvironment: false });
      },
      CompletedToggleLocalEnvironment: ($, { error }) =>
        $.evolve({ togglingLocalEnvironment: false, error }),
      RequestedOpenRowMenu: ($, { environmentId }) => $.evolve({ rowMenu: environmentId }),
      RequestedCloseRowMenu: ($) => $.evolve({ rowMenu: null }),
      PickedRowMenuItem: ($, { environmentId, value }) => {
        const closed = $.evolve({ rowMenu: null, iconMenu: null });
        const env = $.model.environments.find((entry) => entry.environmentId === environmentId);
        switch (value) {
          case "retry":
            return closed.run(RetrySavedEnvironment.make({ environmentId }));
          case "routes":
            return closed.evolve({ routesOpen: (open) => toggled(open, environmentId) });
          case "mcp": {
            const url = env?.mcpUrl ?? null;
            if (url === null) return closed;
            const m = messagesFor($.reads.i18n.locale);
            return closed.run(
              CopyConnectionText.make({ text: url }).pipe(
                actionResult((error) =>
                  ConnectionsSettingsMessage.CompletedCopy({
                    error,
                    title: m(msg("MCP URL copied")),
                  }),
                ),
              ),
            );
          }
          case "remove":
            // Removing a T3 Connect route keeps the account registration; a separate dialog
            // says so and points at deregistration.
            if (hasCloudPublicConfig() && $.model.relayManaged.includes(environmentId)) {
              return closed.evolve({
                pendingT3ConnectRemoval: { environmentId, label: env?.label ?? "" },
              });
            }
            {
              const m = messagesFor($.reads.i18n.locale);
              return closed.evolve({
                confirming: ConfirmDialog.opened(
                  confirmQuestion(
                    m(
                      msg`Remove ${{ environment: env?.label ?? "" }} from this device?
This forgets its pairing, credentials, and cached threads here. Switch it off instead to keep it saved.`,
                    ),
                    true,
                  ),
                  { _tag: "RemoveEnvironment", environmentId },
                ),
              });
            }
          default:
            return closed;
        }
      },
      CompletedRemove: ($, { error }) => $.evolve({ error, busy: null }),
      ReceivedMachine: ($, { environmentId, machine }) =>
        $.evolve({ machines: (machines) => ({ ...machines, [environmentId]: machine }) }),
      PressedToggleRoutes: ($, { environmentId }) =>
        $.evolve({ routesOpen: (open) => toggled(open, environmentId) }),
      PressedTogglePermissions: ($, { environmentId }) => {
        const opening = !$.model.permissionsOpen.includes(environmentId);
        const next = $.evolve({ permissionsOpen: (open) => toggled(open, environmentId) });
        return opening
          ? next
              .evolve({ grants: (grants) => ({ ...grants, [environmentId]: null }) })
              .run(
                LoadSessionGrants.make({ environmentId }).pipe(
                  Command.map((grants) =>
                    ConnectionsSettingsMessage.ReceivedGrants({ environmentId, grants }),
                  ),
                ),
              )
          : next;
      },
      PressedToggleDiagnosis: ($, { environmentId }) =>
        $.evolve({ diagnosisOpen: (open) => toggled(open, environmentId) }),
      ReceivedGrants: ($, { environmentId, grants }) =>
        $.evolve({ grants: (current) => ({ ...current, [environmentId]: grants }) }),
      ToggledEnabled: ($, { environmentId, enabled }) =>
        $.model.busy !== null
          ? $.model
          : $.evolve({ busy: environmentId }).run(
              SetEnvironmentEnabled.make({ environmentId, enabled }).pipe(
                actionResult((error) => ConnectionsSettingsMessage.CompletedAction({ error })),
              ),
            ),
      CompletedAction: ($, { error }) => $.evolve({ busy: null, error }),
      PressedRetry: ($, { environmentId }) => $.run(RetrySavedEnvironment.make({ environmentId })),
      PressedCopyDiagnostics: ($, { text }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.run(
          CopyConnectionText.make({ text }).pipe(
            actionResult((error) =>
              ConnectionsSettingsMessage.CompletedCopy({
                error,
                title: m(msg("Diagnostics copied")),
              }),
            ),
          ),
        );
      },
      CompletedCopy: ($, { error, title }) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "connections-copy",
            variant: error === null ? "success" : "error",
            title: error === null ? title : error,
          }),
        ),
      PressedAddRoute: ($, { environmentId, label }) =>
        $.evolve({ addDraft: emptyAddDraft({ environmentId, label }), addError: null }),
      PressedRemoveRoute: ($, { environmentId, routeId, question }) =>
        $.evolve({
          confirming: ConfirmDialog.opened(confirmQuestion(question, true), {
            _tag: "RemoveRoute",
            environmentId,
            routeId,
          }),
        }),
      RequestedIconMenu: ($, { environmentId }) => $.evolve({ iconMenu: environmentId }),
      PickedIcon: ($, { environmentId, value }) => {
        if (!isEnvironmentMachineKind(value)) return $.model;
        const machine = $.model.machines[environmentId];
        if (machine === undefined || machine.machine === value) {
          return $.evolve({ rowMenu: null, iconMenu: null });
        }
        return $.evolve({
          rowMenu: null,
          iconMenu: null,
          machines: (machines) => ({
            ...machines,
            [environmentId]: { ...machine, machine: value },
          }),
        }).run(
          SetEnvironmentIcon.make({
            environmentId,
            icon: value === (machine.detected ?? "server") ? null : value,
          }).pipe(actionResult((error) => ConnectionsSettingsMessage.CompletedAction({ error }))),
        );
      },
      Ticked: ($, { now }) => $.evolve({ now }),
      ReceivedLoadBalancing: ($, { enabled, weights }) =>
        $.evolve({ loadBalancingEnabled: enabled, loadBalancingWeights: weights }),
      ToggledLoadBalancing: ($, { enabled }) =>
        $.evolve({ loadBalancingEnabled: enabled }).run(UpdateLoadBalancing.make({ enabled })),
      PickedLoadPreference: ($, { environmentId, weight }) => {
        const weights = { ...$.model.loadBalancingWeights, [environmentId]: weight };
        return $.evolve({ loadBalancingWeights: weights }).run(
          UpdateLoadBalancing.make({ weights }),
        );
      },
      ReceivedPullRequestRouting: ($, { permissions }) =>
        $.evolve({ pullRequestRouting: permissions }),
      PickedPullRequestRouting: ($, { environmentId, permission }) =>
        $.evolve({ savingRouting: true }).run(
          SetPullRequestRouting.make({ environmentId, permission }).pipe(
            actionResult((error) =>
              ConnectionsSettingsMessage.CompletedPullRequestRouting({ error }),
            ),
          ),
        ),
      CompletedPullRequestRouting: ($, { error }) => {
        const m = messagesFor($.reads.i18n.locale);
        const done = $.evolve({ savingRouting: false });
        return error === null
          ? done
          : done.send(
              Toast.Owner,
              Toast.add({
                id: "pull-request-routing",
                variant: "error",
                title: m(msg("Could not save pull request routing permission")),
              }),
            );
      },
      ToggledFold: ($, { fold }) =>
        $.evolve({
          folds: (folds) =>
            folds.includes(fold) ? folds.filter((value) => value !== fold) : [...folds, fold],
        }),
      PannedMap: ($, { x, y }) => $.evolve({ panX: x, panY: y }),
      ZoomedMap: ($, { factor }) => {
        const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, $.model.zoom * factor));
        const applied = zoom / $.model.zoom;
        return $.evolve({ zoom, panX: $.model.panX * applied, panY: $.model.panY * applied });
      },
      BoxedMap: ($, { ids }) => {
        const machines = ids.filter((id) => id !== "client");
        return machines.length === 0
          ? $.model
          : $.evolve({
              mapSelection: null,
              ticked: (ticked) => [...new Set([...ticked, ...machines])],
            });
      },
      PressedMapEmpty: ($) => $.evolve({ mapSelection: null }),
      PressedMapDeselect: ($) => $.evolve({ mapSelection: null, ticked: [] }),
      PressedClearTicked: ($) => $.evolve({ ticked: [] }),
      ToggledMapHelp: ($, { open }) => $.evolve({ helpOpen: open }),
      PressedLinkEnvironment: ($) =>
        $.evolve({
          linkDraft: {
            url: "",
            pairingCode: "",
            access: "approval-required",
            choice: null,
            selectOpen: false,
            mintFailed: [],
          },
          linkMachines: [],
          linkMintable: {},
        }).run(
          LoadLinkMachines.make().pipe(
            Command.map((machines) =>
              ConnectionsSettingsMessage.ReceivedLinkMachines({ machines: [...machines] }),
            ),
          ),
        ),
      ReceivedLinkMachines: ($, { machines }) => $.evolve({ linkMachines: machines }),
      ReceivedLinkMint: ($, { environmentId, mintable }) =>
        $.evolve({ linkMintable: (current) => ({ ...current, [environmentId]: mintable }) }),
      RequestedOpenLinkMachineSelect: ($) =>
        $.evolve({
          linkDraft: (draft) => (draft === null ? null : { ...draft, selectOpen: true }),
        }),
      RequestedCloseLinkMachineSelect: ($) =>
        $.evolve({
          linkDraft: (draft) => (draft === null ? null : { ...draft, selectOpen: false }),
        }),
      PickedLinkMachine: ($, { value }) => {
        const picked = $.evolve({
          linkDraft: (draft) =>
            draft === null ? null : { ...draft, choice: value, selectOpen: false },
        });
        const machine = $.model.linkMachines.find((candidate) => candidate.environmentId === value);
        return machine === undefined || machine.environmentId in $.model.linkMintable
          ? picked
          : picked.run(
              CheckLinkMint.make({ environmentId: machine.environmentId }).pipe(
                Command.map(({ environmentId, mintable }) =>
                  ConnectionsSettingsMessage.ReceivedLinkMint({ environmentId, mintable }),
                ),
              ),
            );
      },
      RequestedCloseLinkDialog: ($) => ($.model.linking ? $.model : $.evolve({ linkDraft: null })),
      ChangedLinkUrl: ($, { value }) =>
        $.evolve({
          linkDraft: (draft) =>
            draft === null
              ? null
              : {
                  ...draft,
                  url: value,
                  // Machines found after typing began must not hide the address being typed.
                  choice: draft.choice ?? ANOTHER_ADDRESS,
                },
        }),
      ChangedLinkCode: ($, { value }) =>
        $.evolve({
          linkDraft: (draft) => (draft === null ? null : { ...draft, pairingCode: value }),
        }),
      ChangedLinkAccess: ($, { value }) =>
        isAccess(value)
          ? $.evolve({
              linkDraft: (draft) => (draft === null ? null : { ...draft, access: value }),
            })
          : $.model,
      PressedSubmitLink: ($) => {
        const draft = $.model.linkDraft;
        if (draft === null || $.model.linking) return $.model;
        const plan = linkPlan(draft, $.model.linkMachines, $.model.linkMintable);
        if (!plan.ready) return $.model;
        const machine = plan.machine;
        const typed = machine === null || plan.needsAddress;
        return $.evolve({ linking: true, error: null }).run(
          LinkToMachine.make({
            urls: typed ? [draft.url.trim()] : [...(machine?.urls ?? [])],
            pairingCode: draft.pairingCode,
            access: draft.access,
            // A typed address links alone: only this app's own addresses name a machine.
            expected:
              typed || machine === null
                ? null
                : { environmentId: machine.environmentId, label: machine.label },
            mint: plan.canMint,
          }).pipe(
            Command.map((outcome) =>
              ConnectionsSettingsMessage.CompletedLinkToMachine({
                label: machine?.label ?? draft.url.trim(),
                outcome,
              }),
            ),
          ),
        );
      },
      CompletedLinkToMachine: ($, { label, outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        if (outcome.error === null) {
          return $.evolve({ linking: false, linkDraft: null }).send(
            Toast.Owner,
            Toast.add({
              id: "link-environment",
              variant: "success",
              title: m(msg`Linked ${{ label }}`),
            }),
          );
        }
        const failedId = outcome.mintFailed ? ($.model.linkDraft?.choice ?? null) : null;
        return $.evolve({
          linking: false,
          linkDraft: (draft) =>
            draft === null || failedId === null
              ? draft
              : { ...draft, mintFailed: [...draft.mintFailed, failedId] },
        }).send(
          Toast.Owner,
          Toast.add({
            id: "link-environment",
            variant: "error",
            title: m(msg("Could not link the environment")),
            description: resolveMarkedText(outcome.error, m),
          }),
        );
      },
      PressedForget: ($, { environmentId }) =>
        $.model.forgetting !== null
          ? $.model
          : $.evolve({ forgetting: environmentId }).run(
              UnlinkPeer.make({ environmentId }).pipe(
                agentsResult((error) => ConnectionsSettingsMessage.CompletedForget({ error })),
              ),
            ),
      CompletedForget: ($, { error }) => $.evolve({ forgetting: null, error }),
      DismissedError: ($) => $.evolve({ error: null }),
      ReceivedConnectDiscovery: ($, { discovery }) => $.evolve({ connectDiscovery: discovery }),
      ReceivedRelayManaged: ($, { ids }) => $.evolve({ relayManaged: ids }),
      ClosedT3ConnectRemoval: ($) => $.evolve({ pendingT3ConnectRemoval: null }),
      ConfirmedT3ConnectRemoval: ($) => {
        const pending = $.model.pendingT3ConnectRemoval;
        if (pending === null) return $.model;
        return $.evolve({ pendingT3ConnectRemoval: null, busy: pending.environmentId }).run(
          RemoveEnvironment.make({ environmentId: pending.environmentId }).pipe(
            Command.map((error) => ConnectionsSettingsMessage.CompletedRemove({ error })),
          ),
        );
      },
      PressedAddT3ConnectRoute: ($) => {
        const target = $.model.addDraft?.routeTarget ?? null;
        if (target === null || $.model.adding) return $.model;
        return $.evolve({ adding: true, addError: null }).run(
          ConnectRelayEnvironment.make({
            environmentId: target.environmentId,
            label: target.label,
          }).pipe(
            Command.map((outcome) =>
              ConnectionsSettingsMessage.CompletedAddT3ConnectRoute({
                label: target.label,
                outcome,
              }),
            ),
          ),
        );
      },
      CompletedAddT3ConnectRoute: ($, { label, outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        if (outcome.error !== null) {
          return $.evolve({ adding: false, addError: resolveMarkedText(outcome.error, m) });
        }
        return $.evolve({ adding: false, addDraft: null }).send(
          Toast.Owner,
          Toast.add({
            id: "environment-added",
            variant: "success",
            title: m(msg("Route added")),
            description: m(
              msg`${{ environment: label }} falls back to T3 Connect when its other routes are unreachable.`,
            ),
          }),
        );
      },
      PressedRetryConnectDiscovery: ($) => $.run(RefreshRelayDiscovery.make()),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      // apps/web's listedEnvironments: the desktop's own WSL backends are not saved machines.
      const saved = model.environments.filter(
        (env) =>
          !env.primary &&
          !(
            env.address !== null &&
            model.desktopLocalAddresses.some((address) => sameAddress(address, env.address!))
          ),
      );
      const peerLinks = h.queries.peerLinks;
      const cloud = hasCloudPublicConfig();
      const savedRow = (env: Environments.EnvironmentEntry) => {
        const environmentId = env.environmentId;
        return SavedRow(
          h,
          {
            env,
            machine: model.machines[environmentId] ?? null,
            menuOpen: model.rowMenu === environmentId,
            iconMenuOpen: model.iconMenu === environmentId,
            routesOpen: model.routesOpen.includes(environmentId),
            permissionsOpen: model.permissionsOpen.includes(environmentId),
            diagnosisOpen: model.diagnosisOpen.includes(environmentId),
            grants: model.grants[environmentId],
            busy: model.busy === environmentId,
            now: model.now,
          },
          {
            onOpenMenu: ConnectionsSettingsMessage.RequestedOpenRowMenu({
              environmentId,
            }),
            onCloseMenu: ConnectionsSettingsMessage.RequestedCloseRowMenu(),
            onPick: (value) =>
              ConnectionsSettingsMessage.PickedRowMenuItem({ environmentId, value }),
            onIconMenu: (open) =>
              ConnectionsSettingsMessage.RequestedIconMenu({
                environmentId: open ? environmentId : null,
              }),
            onPickIcon: (value) => ConnectionsSettingsMessage.PickedIcon({ environmentId, value }),
            onToggleRoutes: ConnectionsSettingsMessage.PressedToggleRoutes({
              environmentId,
            }),
            onTogglePermissions: ConnectionsSettingsMessage.PressedTogglePermissions({
              environmentId,
            }),
            onToggleDiagnosis: ConnectionsSettingsMessage.PressedToggleDiagnosis({
              environmentId,
            }),
            onSetEnabled: (enabled) =>
              ConnectionsSettingsMessage.ToggledEnabled({ environmentId, enabled }),
            onRetry: ConnectionsSettingsMessage.PressedRetry({ environmentId }),
            onCopyDiagnostics: (text) =>
              ConnectionsSettingsMessage.PressedCopyDiagnostics({ text }),
            onAddRoute: ConnectionsSettingsMessage.PressedAddRoute({
              environmentId,
              label: env.label,
            }),
            onRemoveRoute: (routeId, question) =>
              ConnectionsSettingsMessage.PressedRemoveRoute({
                environmentId,
                routeId,
                question,
              }),
          },
          m,
        );
      };
      const savedIds = new Set<string>(model.environments.map((env) => env.environmentId));
      const connectDiscovery = model.connectDiscovery;
      // A failed listing is not an account with no machines: say so, with a way to ask again.
      const connectProblem =
        connectDiscovery === null || connectDiscovery.refreshing
          ? null
          : connectDiscovery.offline && !connectDiscovery.listed
            ? m(msg("You appear to be offline."))
            : connectDiscovery.error === null
              ? null
              : resolveMarkedText(connectDiscovery.error, m);
      // apps/web's loadBalancingEnvironments: the primary and every saved machine switched on.
      const balanced = model.environments
        .filter((env) => env.primary || env.enabled !== false)
        .map((env) => ({
          env,
          kind: env.primary
            ? model.primaryMachine
            : (model.machines[env.environmentId]?.machine ?? "server"),
        }));
      return Settings.Page(h).children(
        isElectron
          ? Settings.Section(h, {
              id: "this-app",
              title: m(msg("This app")),
              children: [
                Settings.Row(h, {
                  id: "local-environment",
                  title: m(msg("Local environment")),
                  description: model.localEnvironmentEnabled
                    ? m(
                        msg(
                          "Run agents on this computer. Turn off to use T3 Code only with remote environments.",
                        ),
                      )
                    : m(msg("Turned off. Agents only run in remote environments.")),
                  control: Switch(h, {
                    checked: model.localEnvironmentEnabled,
                    disabled: model.togglingLocalEnvironment,
                    label: m(msg("Local environment")),
                    onToggle: ConnectionsSettingsMessage.PressedToggleLocalEnvironment(),
                  }),
                }),
              ],
            })
          : null,
        Settings.Section(h, {
          id: "remote-environments",
          title: m(msg("Environments")),
          titleAction: ViewSwitch(h, model.view, m),
          headerAction: Button(h, {
            size: "xs",
            variant: "ghost-muted",
            onPress: ConnectionsSettingsMessage.PressedAddEnvironment(),
          })
            .attr("aria-label", m(msg("Add environment")))
            .children(
              LucideIcon(h, Plus, { size: 12 }),
              h.span.children(m(msg("Add environment"))),
            ),
          children:
            model.view === "map"
              ? ConnectionsMap(h, {
                  environments: model.environments,
                  links: peerLinkSummary(model.linksOffered, peerLinks),
                  query: model.mapQuery,
                  zoom: model.zoom,
                  primaryMachine: model.primaryMachine,
                  primaryVersion: model.primaryVersion,
                  machines: model.machines,
                  selection: model.mapSelection,
                  panX: model.panX,
                  panY: model.panY,
                  ticked: model.ticked,
                  helpOpen: model.helpOpen,
                  onSelect: (id) => ConnectionsSettingsMessage.PressedMapNode({ id }),
                  onQuery: (value) => ConnectionsSettingsMessage.ChangedMapQuery({ value }),
                  onZoomIn: ConnectionsSettingsMessage.PressedZoomIn(),
                  onZoomOut: ConnectionsSettingsMessage.PressedZoomOut(),
                  onFit: ConnectionsSettingsMessage.PressedFitMap(),
                  onGesture: (gesture) => {
                    switch (gesture._tag) {
                      case "Panned":
                        return ConnectionsSettingsMessage.PannedMap({ x: gesture.x, y: gesture.y });
                      case "Zoomed":
                        return ConnectionsSettingsMessage.ZoomedMap({ factor: gesture.factor });
                      case "Boxed":
                        return ConnectionsSettingsMessage.BoxedMap({ ids: [...gesture.ids] });
                      case "TappedEmpty":
                        return ConnectionsSettingsMessage.PressedMapEmpty();
                    }
                  },
                  onDeselect: ConnectionsSettingsMessage.PressedMapDeselect(),
                  onClearTicked: ConnectionsSettingsMessage.PressedClearTicked(),
                  onHelp: (open) => ConnectionsSettingsMessage.ToggledMapHelp({ open }),
                  connect: cloud
                    ? {
                        machines: (connectDiscovery?.machines ?? [])
                          .filter((machine) => !savedIds.has(machine.environmentId))
                          .map((machine) => ({
                            environmentId: machine.environmentId,
                            label: machine.label,
                            availability: machine.availability,
                          })),
                        problem: connectProblem,
                        onRetry: ConnectionsSettingsMessage.PressedRetryConnectDiscovery(),
                        renderMachine: (environmentId) =>
                          CloudEnvironmentConnectRows(h, {
                            key: `connect-machine:${environmentId}`,
                            props: { only: EnvironmentId.make(environmentId) },
                          }),
                      }
                    : undefined,
                  m,
                })
              : cloud
                ? [
                    ...saved.map((env) => savedRow(env)),
                    CloudEnvironmentConnectRows(h, { props: { empty: "remote-environments" } }),
                  ]
                : saved.length === 0
                  ? [
                      Empty(h, {
                        title: m(msg("No saved remote environments")),
                        description: m(msg("Click “Add environment” to pair another environment.")),
                        icon: LucideIcon(h, ChevronsLeftRightEllipsis, { size: 18 }),
                        size: "list",
                      }),
                    ]
                  : saved.map((env) => savedRow(env)),
        }),
        model.view === "list" && model.linksOffered
          ? Settings.Section(h, {
              id: "linked-environments",
              title: m(msg("Linked environments")),
              headerAction: Button(h, {
                size: "xs",
                variant: "default",
                onPress: ConnectionsSettingsMessage.PressedLinkEnvironment(),
              })
                .attr("aria-label", m(msg("Link an environment")))
                .children(
                  LucideIcon(h, Plus, { size: 12 }),
                  m(msg({ context: "verb, links an environment" })`Link`),
                ),
              children: AsyncResult.match(peerLinks, {
                onInitial: () => [
                  Settings.SkeletonRows(h, {
                    label: m(msg("Loading linked environments…")),
                    controls: ["button"],
                  }),
                ],
                onFailure: () => [
                  Settings.Row(h, {
                    title: m(msg("Could not load linked environments")),
                    description: Option.getOrUndefined(
                      Option.map(
                        AsyncResult.error(peerLinks),
                        SettingsAgentsApi.settingsAgentsErrorText,
                      ),
                    ),
                  }),
                ],
                onSuccess: ({ value: links }) =>
                  links.length === 0
                    ? [
                        Settings.Row(h, {
                          title: m(msg("No linked environments")),
                          description: m(
                            msg(
                              "Link another machine running T3 Code, such as a VPS, so agents here can launch and drive threads there.",
                            ),
                          ),
                        }),
                      ]
                    : links.map((link) =>
                        LinkedRow(h, link, model.forgetting === link.environmentId, m),
                      ),
              }),
            })
          : null,
        LoadBalancingSection(h, {
          machines: balanced,
          enabled: model.loadBalancingEnabled,
          weights: model.loadBalancingWeights,
          open: model.folds.includes("load-balancing"),
          onToggleOpen: ConnectionsSettingsMessage.ToggledFold({ fold: "load-balancing" }),
          onSetEnabled: (enabled) => ConnectionsSettingsMessage.ToggledLoadBalancing({ enabled }),
          onPick: (environmentId, weight) =>
            ConnectionsSettingsMessage.PickedLoadPreference({ environmentId, weight }),
          m,
        }),
        PullRequestSharingSection(h, {
          machines: balanced,
          permissions: model.pullRequestRouting,
          open: model.folds.includes("pull-request-sharing"),
          saving: model.savingRouting,
          onToggleOpen: ConnectionsSettingsMessage.ToggledFold({ fold: "pull-request-sharing" }),
          onPick: (environmentId, permission) =>
            ConnectionsSettingsMessage.PickedPullRequestRouting({ environmentId, permission }),
          m,
        }),
        model.addDraft
          ? AddEnvironmentDialog(
              h,
              model.addDraft,
              model.adding,
              model.addError,
              cloud &&
                model.addDraft.routeTarget !== null &&
                !model.relayManaged.includes(model.addDraft.routeTarget.environmentId) &&
                (model.connectDiscovery?.machines ?? []).some(
                  (machine) => machine.environmentId === model.addDraft?.routeTarget?.environmentId,
                ),
              {
                hosts:
                  model.sshHosts === null
                    ? null
                    : unsavedSshHosts(model.sshHosts, model.environments),
                error: model.sshHostsError,
              },
              m,
            )
          : null,
        cloud
          ? RemoveT3ConnectEnvironmentDialog(h, {
              props: {
                environmentLabel: model.pendingT3ConnectRemoval?.label ?? null,
                environmentId: model.pendingT3ConnectRemoval?.environmentId ?? null,
              },
              onEmit: (event) =>
                event._tag === "Confirmed"
                  ? ConnectionsSettingsMessage.ConfirmedT3ConnectRemoval()
                  : ConnectionsSettingsMessage.ClosedT3ConnectRemoval(),
            })
          : null,
        model.linkDraft
          ? LinkDialog(
              h,
              model.linkDraft,
              model.linking,
              {
                machines: model.linkMachines,
                mintable: model.linkMintable,
                linkedIds: AsyncResult.isSuccess(peerLinks)
                  ? peerLinks.value
                      .filter((link) => link.status !== "expired")
                      .map((link) => link.environmentId)
                  : [],
                sourceLabel: model.environments.find((env) => env.primary)?.label ?? null,
              },
              m,
            )
          : null,
        model.error === null
          ? null
          : AgentsBanner(
              h,
              {
                tone: "error",
                text: model.error,
                onDismiss: ConnectionsSettingsMessage.DismissedError(),
              },
              m,
            ),
        ConfirmDialog.Root(h, {
          m,
          state: model.confirming,
          onConfirm: ConnectionsSettingsMessage.PressedConfirmDialog(),
          onCancel: ConnectionsSettingsMessage.CancelledConfirmDialog(),
        }),
      );
    },
  })
  .pipe(
    Component.provide([
      GetAgentsPeerLinks.layer,
      LinkToMachine.layer,
      LoadLinkMachines.layer,
      CheckLinkMint.layer,
      UnlinkPeer.layer,
      AddEnvironment.layer,
      ConnectSshEnvironment.layer,
      DiscoverSshHosts.layer,
      ToggleLocalEnvironment.layer,
      RemoveEnvironment.layer,
      ConnectRelayEnvironment.layer,
      RefreshRelayDiscovery.layer,
      RetrySavedEnvironment.layer,
      CopyConnectionText.layer,
      SetEnvironmentEnabled.layer,
      RemoveEnvironmentRoute.layer,
      LoadSessionGrants.layer,
      SetEnvironmentIcon.layer,
      SetPullRequestRouting.layer,
      UpdateLoadBalancing.layer,
    ]),
  );
