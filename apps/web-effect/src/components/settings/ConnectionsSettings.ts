import { bidiTitle } from "../../lib/bidi.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { PullRequestRoutingPermission, unsavedSshHosts } from "@t3tools/client-runtime/connection";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import {
  ANOTHER_ADDRESS,
  linkDestination,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  DesktopDiscoveredSshHostSchema,
  type DesktopDiscoveredSshHost,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@t3tools/contracts/ipc";
import { EnvironmentMachineKind, isEnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronsLeftRightEllipsis, Plus, Terminal } from "lucide";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  errorDisplayMessage,
  resolveMarkedText,
  thrownErrorMessage,
} from "@t3tools/client-runtime/errors";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import * as Environments from "../../services/Environments.ts";
import { ReloadPage } from "../app/reloadPage.ts";
import { parsePairingUrlFields } from "./connections/pairingFields.ts";
import { confirmQuestion } from "./connections/confirmQuestion.ts";
import { LinkSeveralDialog } from "./connections/LinkSeveralDialog.ts";
import {
  clearConnectPrefill,
  ConnectPrefill,
  ReadConnectPrefill,
} from "./connections/connectPrefill.ts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../../lib/keybindings.ts";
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
import { ConnectionsMap, MapNodeRef, peerLinkStatusText } from "./AgentsConnectionsMap.ts";
import { peerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import { MachineIcon } from "./AgentsMachineIcon.ts";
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
  LocalRow,
  SavedRow,
  savedHeading,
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
import {
  canSaveRename,
  RenameEnvironmentDialog,
  type RenameTarget,
  renameValue,
} from "./connections/renameEnvironment.ts";
import {
  environmentPinFailedToast,
  isPinnedSectionBoundary,
  SetEnvironmentPinned,
  setEnvironmentPinned,
} from "./connections/environmentPin.ts";
import { desktopBridge, DesktopWindow, isElectron } from "../../lib/desktop.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { type FoldTargets, foldsHoldingTarget, openFoldsOnSearchJump } from "./searchFallbacks.ts";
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
import { Shortcut as CommandShortcut } from "../../ui/Command.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { GetHostPeerLinks } from "../../queries/settings/GetHostPeerLinks.ts";
import { GetSessionGrants } from "../../queries/settings/GetSessionGrants.ts";
import { fleetGraphOf, GetFleetMachines, linkHosts, phaseOf } from "./connections/fleetGraph.ts";
import { linkBackOffer } from "@t3tools/client-runtime/link-batch";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { ServerConfig as ServerConfigContract } from "@t3tools/contracts/server";
import type { ConnectDiscovery as ConnectDiscoveryType } from "../cloud/cloudConnectionCommands.ts";
import {
  fleetFocusRects,
  fleetLinkAction,
  fleetLinkOffer,
  fleetStacks,
  layoutFleetGraph,
  nextFleetNode,
  type FleetLinkOffer,
} from "@t3tools/client-runtime/environments-map";
import { AgentsPeerLinksTag } from "../../domain/settings/AgentsModel.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import {
  LinkAddressPrefill,
  linkAddressPrefill,
  linkAddressTarget,
} from "./connections/linkPrefill.ts";
import { sparseSettingsReply } from "../../services/serverSettingsWire.ts";
import { textDirection } from "@t3tools/shared/textDirection";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

const LinkDraft = Schema.Struct({
  url: Schema.String,
  pairingCode: Schema.String,
  access: AuthMcpClientAccess,
  /** The picked machine's id or ANOTHER_ADDRESS; null until the user picks. */
  choice: Schema.NullOr(Schema.String),
  selectOpen: Schema.Boolean,
  /** Machines whose minting failed, so the dialog asks for a code instead. */
  mintFailed: Schema.Array(Schema.String),
  /** The environment the link is made on; this page's own when null. */
  source: Schema.optionalKey(Schema.NullOr(EnvironmentId)),
  /** The address the map knows for the machine the dialog opened for. */
  prefill: Schema.optionalKey(Schema.NullOr(LinkAddressPrefill)),
});

const FleetFocusSchema = Schema.Struct({
  kind: Schema.Literals(["node", "edge", "stack"]),
  id: Schema.String,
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
  /** apps/web's prefill: a machine to connect to, from a link such as a linked thread's. */
  connectTarget: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  ),
});

const SavedMachineSchema = Schema.Struct({
  machine: EnvironmentMachineKind,
  detected: Schema.NullOr(Schema.String),
  version: Schema.String,
  /** The server accepts a new `environmentName`. */
  renamable: Schema.Boolean,
});

const Fold = Schema.Literals(["load-balancing", "pull-request-sharing"]);

// apps/web's FoldedSettingsSection: a search jump to a folded section opens it.
const FOLD_TARGETS: FoldTargets<typeof Fold.Type> = [
  ["load-balancing", ["load-balancing"]],
  ["pull-request-sharing", ["pull-request-routing"]],
];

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

/** apps/web's pairRouteDirectly: a found address paired over the live T3 Connect session. */
class PairRouteDirectly extends Command.Service<PairRouteDirectly>()(
  "settings/ConnectionsSettings/PairRouteDirectly",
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
          .pairRouteDirectly(environmentId, routeId)
          .pipe(
            Effect.mapError(
              (error) => new ConnectionActionError({ message: errorDisplayMessage(error) ?? "" }),
            ),
          );
    }),
  );
}

class ReorderEnvironmentRoutes extends Command.Service<ReorderEnvironmentRoutes>()(
  "settings/ConnectionsSettings/ReorderEnvironmentRoutes",
  {
    args: { environmentId: EnvironmentId, routeIds: Schema.Array(Schema.String) },
    success: Schema.Void,
    error: ConnectionActionError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, routeIds }) =>
        environments
          .reorderRoutes(environmentId, routeIds)
          .pipe(Effect.asVoid, Effect.mapError(actionError));
    }),
  );
}

class RenameEnvironment extends Command.Service<RenameEnvironment>()(
  "settings/ConnectionsSettings/RenameEnvironment",
  {
    args: { environmentId: EnvironmentId, label: Schema.String },
    success: Schema.Void,
    error: ConnectionActionError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, label }) =>
        environments
          .setLabel(environmentId, label)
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
            client[WS_METHODS.serverUpdateSettings]({
              patch: { environmentIcon: icon },
              ...sparseSettingsReply,
            }),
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
  /** `source` holds the link; this page's own environment when absent. */
  args: { environmentId: EnvironmentId, source: Schema.optionalKey(EnvironmentId) },
  success: Schema.Void,
  error: SettingsAgentsApi.SettingsAgentsError,
  invalidates: () => [AgentsPeerLinksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      const services = yield* EnvironmentServices.EnvironmentServices;
      return ({ environmentId, source }) =>
        source === undefined
          ? api.unlinkPeer(environmentId).pipe(Effect.asVoid)
          : EnvironmentServices.inEnvironment(source)(
              Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (routed) =>
                routed.unlinkPeer(environmentId),
              ),
            ).pipe(
              Effect.asVoid,
              Effect.provideService(SettingsAgentsApi.SettingsAgentsApi, api),
              Effect.provideService(EnvironmentServices.EnvironmentServices, services),
            );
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
  ChangedRenameLabel: { value: Schema.String },
  ChangedRoomForMap: { roomForMap: Schema.Boolean },
  PressedLinkSeveral: {},
  ToggledLoadPreferenceMenu: { environmentId: Schema.NullOr(EnvironmentId) },
  ClosedLinkSeveral: {},
  PressedSaveRename: {},
  RequestedCloseRename: {},
  CompletedRename: { error: Schema.NullOr(Schema.String) },
  PressedReorderRoutes: { environmentId: EnvironmentId, routeIds: Schema.Array(Schema.String) },
  PressedPairDirectly: { environmentId: EnvironmentId, routeId: Schema.String },
  CompletedPairDirectly: { error: Schema.NullOr(Schema.String) },
  CompletedCopyTraceId: { error: Schema.NullOr(Schema.String) },
  ReceivedPrimaryMachine: {
    machine: EnvironmentMachineKind,
    version: Schema.String,
    linksOffered: Schema.Boolean,
  },
  SelectedMapFocus: { focus: Schema.NullOr(FleetFocusSchema) },
  TickedMapNodes: { ids: Schema.Array(Schema.String) },
  RovedMap: { id: Schema.String },
  ReceivedConnectPrefill: {
    request: Schema.NullOr(
      Schema.Struct({ prefill: ConnectPrefill, project: Schema.NullOr(Schema.String) }),
    ),
  },
  PressedMapArrow: {
    id: Schema.String,
    direction: Schema.Literals(["up", "down", "left", "right"]),
  },
  PressedMapLink: { sourceId: Schema.String, targetId: Schema.NullOr(Schema.String) },
  PressedMapLinkSeveral: { sourceId: Schema.String },
  PressedMapLinkOne: { sourceId: Schema.String, targetId: Schema.String },
  StartedLinkDrag: { sourceId: Schema.String },
  DraggedLinkOver: { targetId: Schema.NullOr(Schema.String) },
  EndedLinkDrag: {},
  DismissedDropped: {},
  ToggledDroppedMenu: { open: Schema.Boolean },
  ToggledStack: { stackId: Schema.String },
  ChangedStackQuery: { value: Schema.String },
  PressedForgetEdge: {
    edgeId: Schema.String,
    source: EnvironmentId,
    environmentId: EnvironmentId,
  },
  CompletedForgetEdge: { error: Schema.NullOr(Schema.String) },
  PressedMapAddEnvironment: {
    environmentId: EnvironmentId,
    label: Schema.String,
    host: Schema.NullOr(Schema.String),
  },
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
  ToggledPinned: { environmentId: EnvironmentId, pinned: Schema.Boolean },
  CompletedPin: { pinned: Schema.Boolean, error: Schema.NullOr(Schema.String) },
  CompletedAction: { error: Schema.NullOr(Schema.String) },
  PressedRetry: { environmentId: EnvironmentId },
  PressedReloadPage: {},
  PressedCopyDiagnostics: { text: Schema.String },
  CompletedCopy: {
    error: Schema.NullOr(Schema.String),
    /** The success toast, or null for none. */
    title: Schema.NullOr(Schema.String),
    description: Schema.optionalKey(Schema.String),
    failureTitle: Schema.String,
  },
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
  JumpedIntoFold: { fold: Fold },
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
/** The saved environment the rename dialog reads: its live name, connection and permission. */
const renameTargetOf = (
  model: {
    readonly environments: ReadonlyArray<Environments.EnvironmentEntry>;
    readonly machines: Readonly<Record<string, { readonly renamable: boolean }>>;
    readonly grants: Readonly<Record<string, SessionGrantsResult | null>>;
  },
  environmentId: EnvironmentId,
): RenameTarget => {
  const env = model.environments.find((entry) => entry.environmentId === environmentId);
  return {
    label: env?.label ?? "",
    connected: env?.phase === "connected",
    renamable: model.machines[environmentId]?.renamable ?? null,
    grants: model.grants[environmentId],
  };
};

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
  /** The primary's keybindings, whose thread-jump shortcuts pick a listed host. */
  keybindings: typeof DEFAULT_RESOLVED_KEYBINDINGS,
  /** Whether this window is the desktop app, which alone reaches SSH hosts. */
  desktop: boolean,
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
        selected
          ? "border-primary/50 bg-primary/5 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2 forced-colors:focus-visible:outline-4 forced-colors:focus-visible:-outline-offset-4"
          : "border-border/60 hover:bg-muted/40",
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
            .attr("dir", "ltr")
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
            .attr("spellcheck", "false")
            .attr("data-broadcast-field", ""),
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
            }).on("keydown", (press) => {
              if (press.composing) return undefined;
              // apps/web: the thread-jump shortcuts pick the nth listed host.
              const command = resolveShortcutCommand(press, {
                keybindings,
                context: { modelPickerOpen: false },
              });
              const index = threadJumpIndexFromCommand(command ?? "");
              const picked = index === null ? undefined : hosts[index];
              if (draft.sshHostsOpen && picked !== undefined) {
                return ConnectionsSettingsMessage.PickedSshHost({
                  value: sshHostSuggestionValue(picked),
                });
              }
              // Enter with no host list open adds the typed host, as apps/web does.
              return press.key === "Enter" &&
                !(draft.sshHostsOpen && hosts.length > 0) &&
                draft.sshHost.trim().length > 0
                ? ConnectionsSettingsMessage.PressedSubmitAdd()
                : undefined;
            }),
            Autocomplete.Content(h, autocomplete, {
              empty:
                ssh.hosts === null
                  ? m(msg("Loading hosts…"))
                  : m(msg`No hosts match "${{ query: draft.sshHost.trim() }}".`),
              // apps/web caps the host list at max-h-72; the popup scrolls beyond it.
              children: [
                h.div.class("max-h-72 overflow-y-auto").children(
                  hosts.map((host, index) => {
                    const value = sshHostSuggestionValue(host);
                    const address = formatSshTarget(host);
                    const jump = index < 9 ? threadJumpCommandForIndex(index) : null;
                    const shortcut =
                      jump === null ? null : shortcutLabelForCommand(jump, { keybindings });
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
                        shortcut === null ? null : CommandShortcut(h, shortcut),
                      );
                  }),
                ),
              ],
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
          .on("keydown", ({ key, composing }) =>
            key === "Enter" && !composing && draft.sshHost.trim().length > 0
              ? ConnectionsSettingsMessage.PressedSubmitAdd()
              : undefined,
          )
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
          .on("keydown", ({ key, composing }) =>
            key === "Enter" && !composing && draft.sshHost.trim().length > 0
              ? ConnectionsSettingsMessage.PressedSubmitAdd()
              : undefined,
          )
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
              draft.routeTarget !== null
                ? m(msg`Add a route to ${{ environment: draft.routeTarget.label }}`)
                : draft.connectTarget
                  ? m(msg`Connect to ${{ environment: draft.connectTarget.label }}`)
                  : m(msg("Add Environment")),
            ),
            Dialog.Description(h, dialog).children(
              draft.routeTarget !== null
                ? m(
                    msg(
                      "Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.",
                    ),
                  )
                : draft.connectTarget
                  ? m(
                      msg`Create a pairing code on ${{ environment: draft.connectTarget.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`,
                    )
                  : m(msg("Pair another environment to this client.")),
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
                    desktop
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
                  "Agents here can then launch, message and wait on threads there. It appears under Clients in that environment's Sharing & access, where it can be revoked.",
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
                    .attr("spellcheck", "false")
                    .attr("data-broadcast-field", ""),
                  machine === null
                    ? null
                    : h.span
                        .class("block text-xs text-muted-foreground")
                        .children(
                          m(
                            msg`Create a link on ${{ label: machine.label }}: Settings → Sharing & access → Clients → Create link, then paste its code here.`,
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

/** apps/web's LinkedEnvironmentRow: health dot, access and status, addresses, and Forget. */
const LinkedRow = (
  h: H,
  link: PeerLinkSummary,
  options: {
    readonly now: number;
    readonly canWrite: boolean;
    readonly forgetting: boolean;
    readonly onForget: Msg;
  },
  m: M,
) => {
  const health = peerLinkHealth(link, DateTime.makeUnsafe(options.now));
  const status = peerLinkStatusText(health, m);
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
                  health.kind === "reachable"
                    ? health.expiresInDays === null
                      ? "bg-success"
                      : "bg-warning"
                    : health.kind === "expired" || health.kind === "failing"
                      ? "bg-destructive"
                      : "bg-muted-foreground/30",
                  status,
                ),
                h.h3
                  .class("text-sm font-medium text-foreground")
                  .attr("dir", textDirection(link.label))
                  .children(link.label),
              ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(`${accessLevelLabel(link.access, m)} · ${status}`),
            h.p.class("truncate text-xs text-muted-foreground/80").children(link.urls.join(", ")),
          ),
        options.canWrite
          ? h.div
              .class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end")
              .children(
                Button(h, {
                  size: "xs",
                  variant: "destructive-outline",
                  disabled: options.forgetting,
                  onPress: options.onForget,
                })
                  .attr("aria-label", m(msg`Forget ${{ name: link.label }}`))
                  .children(options.forgetting ? m(msg("Forgetting…")) : m(msg("Forget"))),
              )
          : null,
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

/** apps/web's `routeTarget ?? prefill`: the machine an added address must answer as. */
const expectedOf = (draft: typeof SavedDraft.Type) =>
  draft.routeTarget?.environmentId ?? draft.connectTarget?.environmentId ?? null;

/** The add dialog's `field` set to `value`, or both fields from a pasted pairing link. */
const changedAddField = (value: string, field: "host" | "pairingCode") => {
  const parsed = parsePairingUrlFields(value);
  return {
    addDraft: (draft: typeof SavedDraft.Type | null): typeof SavedDraft.Type | null =>
      draft === null
        ? null
        : parsed === null
          ? { ...draft, [field]: value }
          : { ...draft, host: parsed.host, pairingCode: parsed.pairingCode },
    addError: null,
  };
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

/** apps/web's unsavedDiscoveredSshHosts: another port of a saved alias is another host. */
const unsavedDiscoveredSshHosts = (
  hosts: ReadonlyArray<DesktopDiscoveredSshHost>,
  environments: ReadonlyArray<Environments.EnvironmentEntry>,
) =>
  unsavedSshHosts(
    hosts,
    environments.flatMap((env) => (env.routes ?? []).flatMap((route) => route.sshTarget ?? [])),
  );

const toggled = (list: ReadonlyArray<string>, id: string) =>
  list.includes(id) ? list.filter((value) => value !== id) : [...list, id];

type Keyed<A, E> = {
  readonly get: (args: {
    readonly environmentId: EnvironmentId;
  }) => Option.Option<{ readonly result: AsyncResult.AsyncResult<A, E> }>;
};

/** The environments map's graph, from the catalog and what each environment reports. */
const mapGraphOf = (
  model: {
    readonly environments: ReadonlyArray<Environments.EnvironmentEntry>;
    readonly connectDiscovery: ConnectDiscoveryType | null;
    readonly primaryMachine: EnvironmentMachineKind;
    readonly machines: Readonly<Record<string, { readonly machine: EnvironmentMachineKind }>>;
  },
  queries: {
    readonly fleetConfigs: Keyed<ServerConfigContract, unknown>;
    readonly fleetGrants: Keyed<SessionGrantsResult, unknown>;
    readonly hostLinks: Keyed<
      ReadonlyArray<PeerLinkSummary>,
      SettingsAgentsApi.SettingsAgentsError
    >;
    readonly fleetMachines: AsyncResult.AsyncResult<ReadonlyArray<LinkMachine>, unknown>;
  },
  m: M,
  nowMs: number,
) => {
  const value = <A, E>(keyed: Keyed<A, E>, environmentId: EnvironmentId) =>
    Option.getOrNull(
      Option.flatMap(keyed.get({ environmentId }), (entry) => AsyncResult.value(entry.result)),
    );
  const machines = Option.getOrElse(
    AsyncResult.value(queries.fleetMachines),
    (): ReadonlyArray<LinkMachine> => [],
  );
  const saved = new Set(model.environments.map((entry) => entry.environmentId));
  const availability = new Map(
    (model.connectDiscovery?.machines ?? []).map((machine) => [
      machine.environmentId,
      machine.availability,
    ]),
  );
  return fleetGraphOf({
    clientLabel: isElectron ? m(msg("This device")) : m(msg("This browser")),
    environments: model.environments,
    machines,
    machineOf: (environmentId) =>
      model.environments.some((entry) => entry.environmentId === environmentId && entry.primary)
        ? model.primaryMachine
        : (model.machines[environmentId]?.machine ?? null),
    factsOf: (environmentId) => {
      const links = Option.getOrUndefined(queries.hostLinks.get({ environmentId }))?.result;
      return {
        config: value(queries.fleetConfigs, environmentId),
        grants: value(queries.fleetGrants, environmentId),
        links:
          links === undefined
            ? undefined
            : AsyncResult.isSuccess(links)
              ? { _tag: "loaded", links: links.value }
              : AsyncResult.isFailure(links)
                ? {
                    _tag: "error",
                    message: Option.getOrElse(
                      Option.map(
                        AsyncResult.error(links),
                        SettingsAgentsApi.settingsAgentsErrorText,
                      ),
                      () => "",
                    ),
                  }
                : { _tag: "loading" },
      };
    },
    connectMachines: hasCloudPublicConfig()
      ? machines
          .filter((machine) => machine.connectOnly && !saved.has(machine.environmentId))
          .map((machine) => ({
            environmentId: machine.environmentId,
            label: machine.label,
            machine: machine.machine,
            availability: availability.get(machine.environmentId) ?? "checking",
          }))
      : [],
    // Health counts days until a link expires; the minute is enough.
    now: Math.floor(nowMs / 60_000) * 60_000,
    m,
  });
};

const loadLinkMachines = LoadLinkMachines.make().pipe(
  Command.map((machines) =>
    ConnectionsSettingsMessage.ReceivedLinkMachines({ machines: [...machines] }),
  ),
);

/**
 * apps/web's openLinkDialog: the link dialog from `source`, with the machine or address an offer
 * names already picked. The primary links from this page's own services.
 */
const linkDraftFor = (
  model: { readonly environments: ReadonlyArray<Environments.EnvironmentEntry> },
  source: EnvironmentId,
  offer: Extract<FleetLinkOffer, { kind: "link" }> | null,
): typeof LinkDraft.Type => ({
  url: offer?.target.kind === "address" ? (offer.target.addresses[0] ?? "") : "",
  pairingCode: "",
  access: "approval-required",
  choice:
    offer === null
      ? null
      : offer.target.kind === "machine"
        ? offer.target.environmentId
        : ANOTHER_ADDRESS,
  selectOpen: false,
  mintFailed: [],
  source: model.environments.some((entry) => entry.environmentId === source && entry.primary)
    ? null
    : source,
  prefill: offer === null ? null : linkAddressPrefill(offer),
});

export const ConnectionsSettings = Html.component({
  name: "ConnectionsSettings",
  props: SettingsSectionProps,
  model: Schema.Struct({
    environments: Schema.Array(Environments.EnvironmentEntry),
    primaryMachine: EnvironmentMachineKind,
    primaryVersion: Schema.NullOr(Schema.String),
    /** The map node whose details show: "client" for this browser, or an environment id. */
    mapFocus: Schema.NullOr(FleetFocusSchema),
    /** Stacks of machines opened on the map. */
    expandedStacks: Schema.Array(Schema.String),
    /** The map machine that holds the tab stop, as apps/web's roving focus. */
    mapRoving: Schema.String,
    /** A link handle being dragged, and the machine it is over. */
    linkDrag: Schema.NullOr(
      Schema.Struct({ sourceId: Schema.String, overId: Schema.NullOr(Schema.String) }),
    ),
    /** A drop none of whose machines can be linked in one go: each needs a pairing code. */
    dropped: Schema.NullOr(
      Schema.Struct({
        kind: Schema.Literal("code-only"),
        sourceId: Schema.String,
        sourceEnvironmentId: EnvironmentId,
        machineIds: Schema.Array(Schema.String),
      }),
    ),
    droppedMenuOpen: Schema.Boolean,
    stackQuery: Schema.String,
    /** The map link being forgotten. */
    forgettingEdge: Schema.NullOr(Schema.String),
    linksOffered: Schema.Boolean,
    view: EnvironmentsView,
    /** Whether the viewport is md or wider; narrower ones only get the list, as apps/web. */
    roomForMap: Schema.Boolean,
    /** apps/web's "Link several…" dialog. */
    /** apps/web's "Link several…" dialog: the environment it links from and what it starts with. */
    linkSeveral: Schema.NullOr(
      Schema.Struct({
        source: Schema.NullOr(EnvironmentId),
        preset: Schema.Array(EnvironmentId),
        presetOnly: Schema.Boolean,
      }),
    ),
    loadPreferenceOpen: Schema.NullOr(EnvironmentId),
    /** Whether the load balancing settings arrived; their controls wait for them. */
    loadBalancingLoaded: Schema.Boolean,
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
    /** The route being paired directly, so its button reads Pairing… and the others wait. */
    pairingRouteId: Schema.NullOr(Schema.String),
    /** A route removal or local-environment relaunch waiting on the confirm dialog. */
    confirming: ConfirmDialog.State(ConfirmSubject),
    /** apps/web's RenameEnvironmentDialog; its draft is null until edited, so it follows the name. */
    renaming: Schema.NullOr(
      Schema.Struct({
        environmentId: EnvironmentId,
        draft: Schema.NullOr(Schema.String),
        saving: Schema.Boolean,
      }),
    ),
  }),
  message: ConnectionsSettingsMessage,
  reads: { now: AppClock, i18n: I18n, desktop: DesktopWindow },
  queries: {
    peerLinks: {
      query: GetAgentsPeerLinks,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    // apps/web's useFleetGraph reads each environment's config, session and links.
    fleetConfigs: {
      queryMany: LiveServerConfig,
      args: ({ model }) =>
        model.environments.map((entry) => ({ environmentId: entry.environmentId })),
    },
    fleetGrants: {
      queryMany: GetSessionGrants,
      args: ({ model }) =>
        model.environments
          .filter((entry) => phaseOf(entry) === "connected")
          .map((entry) => ({ environmentId: entry.environmentId })),
    },
    fleetMachines: { query: GetFleetMachines, args: () => ({}) },
    hostLinks: {
      queryMany: GetHostPeerLinks,
      args: ({ model, queries }) =>
        linkHosts(model.environments, (environmentId) =>
          Option.getOrNull(
            Option.flatMap(queries.fleetConfigs.get({ environmentId }), (entry) =>
              AsyncResult.value(entry.result),
            ),
          ),
        ).map((entry) => ({ environmentId: entry.environmentId })),
    },
  },
  restore: (model) => ({
    ...model,
    adding: false,
    togglingLocalEnvironment: false,
    linking: false,
    forgetting: null,
    pendingT3ConnectRemoval: null,
    renaming: null,
    rowMenu: null,
    iconMenu: null,
    busy: null,
    savingRouting: false,
    helpOpen: false,
    confirming: null,
  }),
})
  .make({
    // A link such as a linked thread's opens Add environment for its machine (?connect=…).
    init: ($) =>
      $.set({
        environments: [],
        primaryMachine: "server",
        primaryVersion: null,
        mapFocus: null,
        expandedStacks: [],
        mapRoving: "client",
        linkDrag: null,
        dropped: null,
        droppedMenuOpen: false,
        stackQuery: "",
        forgettingEdge: null,
        linksOffered: false,
        view: "map",
        roomForMap: true,
        linkSeveral: null,
        loadPreferenceOpen: null,
        loadBalancingLoaded: false,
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
        folds: foldsHoldingTarget($.props.searchTarget, FOLD_TARGETS),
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
        pairingRouteId: null,
        confirming: null,
        renaming: null,
      }).run(
        ReadConnectPrefill.make().pipe(
          Command.map((request) => ConnectionsSettingsMessage.ReceivedConnectPrefill({ request })),
        ),
      ),
    subscriptions: ({ model, props }) => [
      openFoldsOnSearchJump(props.searchTarget, FOLD_TARGETS, (fold) =>
        ConnectionsSettingsMessage.JumpedIntoFold({ fold }),
      ),
      HtmlSubscription.onMediaQuery("(min-width: 48rem)", (roomForMap) =>
        ConnectionsSettingsMessage.ChangedRoomForMap({ roomForMap }),
      ),
      ...(hasCloudPublicConfig()
        ? [
            connectDiscoverySubscription("connect-discovery", (discovery) =>
              ConnectionsSettingsMessage.ReceivedConnectDiscovery({ discovery }),
            ),
            relayManagedSubscription("relay-managed", (ids) =>
              ConnectionsSettingsMessage.ReceivedRelayManaged({ ids: [...ids] }),
            ),
            // The list's own rows ask on mount; the map asks once as apps/web's map does.
            model.view === "map" && model.roomForMap
              ? refreshDiscoveryOnMount("connect-map-discovery")
              : null,
          ]
        : []),
      // Offline ones too: apps/web shows a saved machine's icon from the config it cached.
      ...model.environments.map((env) =>
        Subscription.make(`machine:${env.environmentId}`, env.environmentId, (environmentId) =>
          savedMachine(environmentId).pipe(
            Stream.map(({ machine, detected, version, renamable }) =>
              ConnectionsSettingsMessage.ReceivedMachine({
                environmentId,
                machine: { machine, detected, version, renamable },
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
      SelectedMapFocus: ($, { focus }) => $.evolve({ mapFocus: focus, stackQuery: "" }),
      ReceivedConnectPrefill: ($, { request }) =>
        request === null
          ? $.model
          : $.evolve({
              addDraft: {
                ...emptyAddDraft(null),
                host: request.prefill.host ?? "",
                connectTarget: {
                  environmentId: request.prefill.environmentId,
                  label: request.prefill.label,
                },
              },
              addError: null,
            }).run(clearConnectPrefill(request.project)),
      RovedMap: ($, { id }) => ($.model.mapRoving === id ? $.model : $.evolve({ mapRoving: id })),
      PressedMapArrow: ($, { id, direction }) => {
        const graph = mapGraphOf(
          $.model,
          $.queries,
          messagesFor($.reads.i18n.locale),
          appClockMs($.reads.now),
        );
        const layout = layoutFleetGraph(graph, fleetStacks(graph, new Set($.model.expandedStacks)));
        const next = nextFleetNode(fleetFocusRects(layout), id, direction);
        return next === null
          ? $.model
          : $.evolve({ mapRoving: next }).run(
              HtmlCommand.focus(MapNodeRef.at(next), () => Component.noop),
            );
      },
      TickedMapNodes: ($, { ids }) =>
        $.evolve({
          ticked: (ticked) => {
            const next = new Set(ticked);
            for (const id of ids) if (!next.delete(id)) next.add(id);
            return [...next];
          },
        }),
      PressedMapLink: ($, { sourceId, targetId }) => {
        const graph = mapGraphOf(
          $.model,
          $.queries,
          messagesFor($.reads.i18n.locale),
          appClockMs($.reads.now),
        );
        const stacks = fleetStacks(graph, new Set($.model.expandedStacks));
        const action = fleetLinkAction(graph, stacks, new Set($.model.ticked), sourceId, targetId);
        const done = $.evolve({ linkDrag: null });
        if (action === null) return done;
        if (action.kind === "code-only") {
          return done.evolve({
            dropped: {
              kind: "code-only",
              sourceId: action.sourceId,
              sourceEnvironmentId: action.sourceEnvironmentId,
              machineIds: [...action.machineIds],
            },
          });
        }
        if (action.kind === "batch") {
          return done.evolve({
            dropped: null,
            linkSeveral: {
              source: action.sourceEnvironmentId,
              preset: [...action.environmentIds],
              presetOnly: true,
            },
          });
        }
        return done
          .evolve({
            dropped: null,
            linkDraft: linkDraftFor($.model, action.sourceEnvironmentId, action.offer),
            linkMachines: [],
            linkMintable: {},
          })
          .run(loadLinkMachines);
      },
      PressedMapLinkSeveral: ($, { sourceId }) => {
        const graph = mapGraphOf(
          $.model,
          $.queries,
          messagesFor($.reads.i18n.locale),
          appClockMs($.reads.now),
        );
        const source = graph.nodes.find((node) => node.id === sourceId);
        if (source?.kind !== "environment" || source.linking !== "ready") return $.model;
        const stacks = fleetStacks(graph, new Set($.model.expandedStacks));
        const action = fleetLinkAction(graph, stacks, new Set($.model.ticked), sourceId, null);
        return $.evolve({
          dropped: null,
          linkSeveral: {
            source: source.environmentId,
            preset: action?.kind === "batch" ? [...action.environmentIds] : [],
            presetOnly: false,
          },
        });
      },
      PressedMapLinkOne: ($, { sourceId, targetId }) => {
        const graph = mapGraphOf(
          $.model,
          $.queries,
          messagesFor($.reads.i18n.locale),
          appClockMs($.reads.now),
        );
        const offer = fleetLinkOffer(graph, sourceId, targetId);
        return offer.kind === "link"
          ? $.evolve({
              dropped: null,
              droppedMenuOpen: false,
              linkDraft: linkDraftFor($.model, offer.sourceEnvironmentId, offer),
              linkMachines: [],
              linkMintable: {},
            }).run(loadLinkMachines)
          : $.model;
      },
      StartedLinkDrag: ($, { sourceId }) => $.evolve({ linkDrag: { sourceId, overId: null } }),
      DraggedLinkOver: ($, { targetId }) =>
        $.evolve({ linkDrag: (drag) => (drag === null ? null : { ...drag, overId: targetId }) }),
      EndedLinkDrag: ($) => $.evolve({ linkDrag: null }),
      DismissedDropped: ($) => $.evolve({ dropped: null, droppedMenuOpen: false }),
      ToggledDroppedMenu: ($, { open }) => $.evolve({ droppedMenuOpen: open }),
      ToggledStack: ($, { stackId }) =>
        $.evolve({
          expandedStacks: (stacks) =>
            stacks.includes(stackId) ? stacks.filter((id) => id !== stackId) : [...stacks, stackId],
        }),
      ChangedStackQuery: ($, { value }) => $.evolve({ stackQuery: value }),
      PressedForgetEdge: ($, { edgeId, source, environmentId }) =>
        $.model.forgettingEdge !== null
          ? $.model
          : $.evolve({ forgettingEdge: edgeId }).run(
              UnlinkPeer.make({ environmentId, source }).pipe(
                agentsResult((error) => ConnectionsSettingsMessage.CompletedForgetEdge({ error })),
              ),
            ),
      CompletedForgetEdge: ($, { error }) =>
        error === null
          ? $.evolve({ forgettingEdge: null, mapFocus: null })
          : $.evolve({ forgettingEdge: null, error }),
      // A machine the map knows only through a link is paired as that machine, at its address.
      PressedMapAddEnvironment: ($, { environmentId, label, host }) =>
        $.evolve({
          addDraft: {
            ...emptyAddDraft(null),
            host: host ?? "",
            connectTarget: { environmentId, label },
          },
          addError: null,
        }),
      PickedView: ($, { view }) => $.evolve({ view }),
      ChangedMapQuery: ($, { value }) => $.evolve({ mapQuery: value }),
      PressedZoomIn: ($) => $.evolve({ zoom: (zoom) => Math.min(MAX_ZOOM, zoom * 1.25) }),
      PressedZoomOut: ($) => $.evolve({ zoom: (zoom) => Math.max(MIN_ZOOM, zoom / 1.25) }),
      PressedFitMap: ($) => $.evolve({ zoom: 1, panX: 0, panY: 0 }),
      PressedAddEnvironment: ($) => $.evolve({ addDraft: emptyAddDraft(null), addError: null }),
      RequestedCloseAddDialog: ($) =>
        $.model.adding ? $.model : $.evolve({ addDraft: null, addError: null }),
      // A pasted pairing link fills both fields, whichever one it lands in, as apps/web does.
      ChangedAddHost: ($, { value }) => $.evolve(changedAddField(value, "host")),
      ChangedAddCode: ($, { value }) => $.evolve(changedAddField(value, "pairingCode")),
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
              expectedEnvironmentId: expectedOf(draft),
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
            expectedEnvironmentId: expectedOf(draft),
          }).pipe(Command.map((error) => ConnectionsSettingsMessage.CompletedAdd({ error }))),
        );
      },
      CompletedAdd: ($, { error }) => {
        if (error !== null) {
          const m = messagesFor($.reads.i18n.locale);
          return $.evolve({ adding: false, addError: error }).send(
            Toast.Owner,
            Toast.add({
              id: "environment-added",
              variant: "error",
              title: m(msg("Could not add backend")),
              description: error,
            }),
          );
        }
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
            expectedEnvironmentId: expectedOf(draft),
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
          case "rename": {
            const opened = closed.evolve({
              renaming: { environmentId, draft: null, saving: false },
            });
            return $.model.grants[environmentId] !== undefined
              ? opened
              : opened
                  .evolve({ grants: (grants) => ({ ...grants, [environmentId]: null }) })
                  .run(
                    LoadSessionGrants.make({ environmentId }).pipe(
                      Command.map((grants) =>
                        ConnectionsSettingsMessage.ReceivedGrants({ environmentId, grants }),
                      ),
                    ),
                  );
          }
          case "trace": {
            const traceId = env?.traceId ?? null;
            if (traceId === null) return closed;
            return closed.run(
              CopyConnectionText.make({ text: traceId }).pipe(
                actionResult((error) => ConnectionsSettingsMessage.CompletedCopyTraceId({ error })),
              ),
            );
          }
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
                    description: m(
                      msg`Add it to an agent, e.g. claude mcp add --transport http t3 ${{ url }}`,
                    ),
                    failureTitle: m(msg("Could not copy MCP URL")),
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
      ToggledPinned: ($, { environmentId, pinned }) =>
        $.evolve({ rowMenu: null }).run(
          setEnvironmentPinned(environmentId, pinned, (error) =>
            ConnectionsSettingsMessage.CompletedPin({ pinned, error }),
          ),
        ),
      CompletedPin: ($, { pinned, error }) =>
        error === null
          ? $.model
          : $.send(
              Toast.Owner,
              environmentPinFailedToast(pinned, error, messagesFor($.reads.i18n.locale)),
            ),
      PressedRetry: ($, { environmentId }) => $.run(RetrySavedEnvironment.make({ environmentId })),
      PressedReloadPage: ($) => $.run(ReloadPage.make({})),
      PressedCopyDiagnostics: ($, { text }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.run(
          CopyConnectionText.make({ text }).pipe(
            actionResult((error) =>
              ConnectionsSettingsMessage.CompletedCopy({
                error,
                title: null,
                failureTitle: m(msg("Could not copy diagnostics")),
              }),
            ),
          ),
        );
      },
      CompletedCopy: ($, { error, title, description, failureTitle }) =>
        error === null && title === null
          ? $.model
          : $.send(
              Toast.Owner,
              Toast.add(
                error === null
                  ? { id: "connections-copy", variant: "success", title: title ?? "", description }
                  : {
                      id: "connections-copy",
                      variant: "error",
                      title: failureTitle,
                      description: error,
                    },
              ),
            ),
      ChangedRoomForMap: ($, { roomForMap }) => $.evolve({ roomForMap }),
      PressedLinkSeveral: ($) =>
        $.evolve({ linkSeveral: { source: null, preset: [], presetOnly: false } }),
      ToggledLoadPreferenceMenu: ($, { environmentId }) =>
        $.evolve({ loadPreferenceOpen: environmentId }),
      ClosedLinkSeveral: ($) => $.evolve({ linkSeveral: null }),
      ChangedRenameLabel: ($, { value }) => {
        const renaming = $.model.renaming;
        if (renaming === null) return $.model;
        const label = renameTargetOf($.model, renaming.environmentId).label;
        return $.evolve({ renaming: { ...renaming, draft: value === label ? null : value } });
      },
      RequestedCloseRename: ($) => $.evolve({ renaming: null }),
      PressedSaveRename: ($) => {
        const renaming = $.model.renaming;
        if (renaming === null || renaming.saving) return $.model;
        const target = renameTargetOf($.model, renaming.environmentId);
        if (!canSaveRename(renaming.draft, target, messagesFor($.reads.i18n.locale))) {
          return $.model;
        }
        // An empty name gives the environment its machine's name.
        return $.evolve({ renaming: { ...renaming, saving: true } }).run(
          RenameEnvironment.make({
            environmentId: renaming.environmentId,
            label: renameValue(renaming.draft, target).trim(),
          }).pipe(actionResult((error) => ConnectionsSettingsMessage.CompletedRename({ error }))),
        );
      },
      CompletedRename: ($, { error }) => {
        if (error === null) return $.evolve({ renaming: null });
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          renaming: (renaming) => (renaming === null ? null : { ...renaming, saving: false }),
        }).send(
          Toast.Owner,
          Toast.add({
            id: "connections-rename",
            variant: "warning",
            title: m(msg("Setting not saved")),
            description: error,
          }),
        );
      },
      PressedPairDirectly: ($, { environmentId, routeId }) =>
        $.model.pairingRouteId !== null
          ? $.model
          : $.evolve({ pairingRouteId: routeId }).run(
              PairRouteDirectly.make({ environmentId, routeId }).pipe(
                actionResult((error) =>
                  ConnectionsSettingsMessage.CompletedPairDirectly({ error }),
                ),
              ),
            ),
      CompletedPairDirectly: ($, { error }) => {
        const step = $.evolve({ pairingRouteId: null });
        if (error === null) return step;
        return step.send(
          Toast.Owner,
          Toast.add({
            id: "pair-route-directly",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(msg("Could not pair directly")),
            ...(error === "" ? {} : { description: error }),
          }),
        );
      },
      PressedReorderRoutes: ($, { environmentId, routeIds }) =>
        $.run(
          ReorderEnvironmentRoutes.make({ environmentId, routeIds }).pipe(
            actionResult((error) => ConnectionsSettingsMessage.CompletedAction({ error })),
          ),
        ),
      CompletedCopyTraceId: ($, { error }) => {
        if (error === null) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "connections-copy",
            variant: "error",
            title: m(msg("Could not copy trace ID")),
            description: error,
          }),
        );
      },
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
        $.evolve({
          loadBalancingEnabled: enabled,
          loadBalancingWeights: weights,
          loadBalancingLoaded: true,
        }),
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
      JumpedIntoFold: ($, { fold }) =>
        $.model.folds.includes(fold) ? $.model : $.evolve({ folds: (folds) => [...folds, fold] }),
      PannedMap: ($, { x, y }) => $.evolve({ panX: x, panY: y }),
      ZoomedMap: ($, { factor }) => {
        const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, $.model.zoom * factor));
        const applied = zoom / $.model.zoom;
        return $.evolve({ zoom, panX: $.model.panX * applied, panY: $.model.panY * applied });
      },
      BoxedMap: ($, { ids }) => {
        // Machines only: the box also meets link badges, handles and stack toggles.
        const machines = ids.filter((id) => id.startsWith("env:") && !id.includes(":link"));
        return machines.length === 0
          ? $.model
          : $.evolve({ ticked: (ticked) => [...new Set([...ticked, ...machines])] });
      },
      PressedMapEmpty: ($) => $.evolve({ mapFocus: null }),
      PressedMapDeselect: ($) => $.evolve({ mapFocus: null, ticked: [] }),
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
        const target =
          machine === null || plan.needsAddress
            ? linkAddressTarget(draft.url, draft.prefill ?? null)
            : {
                urls: machine.urls,
                expected: { environmentId: machine.environmentId, label: machine.label },
              };
        return $.evolve({ linking: true, error: null }).run(
          LinkToMachine.make({
            urls: [...target.urls],
            pairingCode: draft.pairingCode,
            access: draft.access,
            expected: target.expected,
            mint: plan.canMint,
            ...(draft.source === null || draft.source === undefined
              ? {}
              : { source: draft.source }),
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
            fullDescription: outcome.fullDescription,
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
    view: (h, rawModel) => {
      // The map is the page's main view where there is room; the list is its equivalent everywhere.
      const model = rawModel.roomForMap ? rawModel : { ...rawModel, view: "list" as const };
      const m = messagesFor(h.reads.i18n.locale);
      // apps/web's listedEnvironments: this machine and the saved ones, but not the desktop's own
      // WSL backends.
      const listed = model.environments.filter(
        (env) =>
          env.primary ||
          !(
            env.address !== null &&
            model.desktopLocalAddresses.some((address) => sameAddress(address, env.address!))
          ),
      );
      const saved = listed.filter((env) => !env.primary);
      const peerLinks = h.queries.peerLinks;
      const cloud = hasCloudPublicConfig();
      const otherMachines = model.environments.filter((entry) => !entry.primary).length;
      const mapGraph = mapGraphOf(model, h.queries, m, appClockMs(h.reads.now));
      const keyedValue = <A, E>(keyed: Keyed<A, E>, environmentId: EnvironmentId) =>
        Option.getOrNull(
          Option.flatMap(keyed.get({ environmentId }), (entry) => AsyncResult.value(entry.result)),
        );
      const writableOn = (environmentId: EnvironmentId) => {
        const grants = keyedValue(h.queries.fleetGrants, environmentId);
        return grants !== null && grants.authenticated && grants.scopes.includes("access:write");
      };
      // apps/web's useLinkBackOffers: which machines can link back to `sourceId` with no code.
      const linkBackFor = (sourceId: EnvironmentId) => {
        const source = model.environments.find((entry) => entry.environmentId === sourceId);
        const urls =
          Option.getOrNull(AsyncResult.value(h.queries.fleetMachines))?.find(
            (machine) => machine.environmentId === sourceId,
          )?.urls ?? [];
        if (source === undefined) return null;
        const offered = model.environments.flatMap((target) => {
          if (target.environmentId === sourceId) return [];
          const offer = linkBackOffer({
            target: {
              connected: phaseOf(target) === "connected",
              offersLinks: offersLinkedEnvironments(
                keyedValue(h.queries.fleetConfigs, target.environmentId),
              ),
              writable: writableOn(target.environmentId),
              links: keyedValue(h.queries.hostLinks, target.environmentId),
            },
            source: {
              environmentId: sourceId,
              connected: phaseOf(source) === "connected",
              writable: writableOn(sourceId),
              urls,
            },
          });
          return offer.kind === "offered" ? [target.environmentId] : [];
        });
        return {
          source: { environmentId: sourceId, label: source.label, urls: [...urls] },
          offered,
        };
      };
      const primaryEnvironmentId = model.environments.find((entry) => entry.primary)?.environmentId;
      const primaryKeybindings =
        primaryEnvironmentId === undefined
          ? DEFAULT_RESOLVED_KEYBINDINGS
          : Option.getOrElse(
              Option.flatMap(
                h.queries.fleetConfigs.get({ environmentId: primaryEnvironmentId }),
                (entry) =>
                  Option.map(AsyncResult.value(entry.result), (config) => config.keybindings),
              ),
              () => DEFAULT_RESOLVED_KEYBINDINGS,
            );
      // apps/web's LinkedEnvironmentsSettings: one section per environment whose links this app reads.
      const hosts = linkHosts(model.environments, (environmentId) =>
        Option.getOrNull(
          Option.flatMap(h.queries.fleetConfigs.get({ environmentId }), (entry) =>
            AsyncResult.value(entry.result),
          ),
        ),
      );
      const severalHosts = hosts.length > 1;
      const now = appClockMs(h.reads.now);
      const linkedSection = (entry: Environments.EnvironmentEntry) => {
        const source = entry.environmentId;
        const result = Option.getOrElse(
          Option.map(h.queries.hostLinks.get({ environmentId: source }), (keyed) => keyed.result),
          (): AsyncResult.AsyncResult<
            ReadonlyArray<PeerLinkSummary>,
            SettingsAgentsApi.SettingsAgentsError
          > => AsyncResult.initial(),
        );
        // apps/web: linking and forgetting there need access:write on that environment.
        const canWrite = writableOn(source);
        const nodeId = `env:${source}`;
        return Settings.Section(h, {
          id: entry.primary ? "linked-environments" : `linked-environments-${source}`,
          title: severalHosts
            ? `${m(msg("Linked environments"))} · ${bidiTitle(entry.label)}`
            : m(msg("Linked environments")),
          headerAction: canWrite
            ? h.div.class("flex items-center gap-2").children(
                otherMachines > 1
                  ? Button(h, {
                      size: "xs",
                      variant: "outline",
                      onPress: entry.primary
                        ? ConnectionsSettingsMessage.PressedLinkSeveral()
                        : ConnectionsSettingsMessage.PressedMapLinkSeveral({ sourceId: nodeId }),
                    }).children(m(msg("Link several…")))
                  : null,
                Button(h, {
                  size: "xs",
                  variant: "default",
                  onPress: entry.primary
                    ? ConnectionsSettingsMessage.PressedLinkEnvironment()
                    : ConnectionsSettingsMessage.PressedMapLink({
                        sourceId: nodeId,
                        targetId: null,
                      }),
                })
                  .attr("aria-label", m(msg("Link an environment")))
                  .children(
                    LucideIcon(h, Plus, { size: 12 }),
                    m(msg({ context: "verb, links an environment" })`Link`),
                  ),
              )
            : null,
          children: AsyncResult.match(result, {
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
                  Option.map(AsyncResult.error(result), SettingsAgentsApi.settingsAgentsErrorText),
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
                    LinkedRow(
                      h,
                      link,
                      {
                        now,
                        canWrite,
                        forgetting: model.forgettingEdge === `${source}>${link.environmentId}`,
                        onForget: ConnectionsSettingsMessage.PressedForgetEdge({
                          edgeId: `${source}>${link.environmentId}`,
                          source,
                          environmentId: link.environmentId,
                        }),
                      },
                      m,
                    ),
                  ),
          }),
        });
      };
      const linkedSections = hosts.map(linkedSection);
      const savedRow = (env: Environments.EnvironmentEntry) => {
        const environmentId = env.environmentId;
        return (env.primary ? LocalRow : SavedRow)(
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
            pairingRouteId: model.pairingRouteId,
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
            onSetPinned: (pinned) =>
              ConnectionsSettingsMessage.ToggledPinned({ environmentId, pinned }),
            onRetry: ConnectionsSettingsMessage.PressedRetry({ environmentId }),
            onReload: ConnectionsSettingsMessage.PressedReloadPage(),
            onCopyDiagnostics: (text) =>
              ConnectionsSettingsMessage.PressedCopyDiagnostics({ text }),
            onAddRoute: ConnectionsSettingsMessage.PressedAddRoute({
              environmentId,
              label: env.label,
            }),
            onReorderRoutes: (routeIds) =>
              ConnectionsSettingsMessage.PressedReorderRoutes({ environmentId, routeIds }),
            onRemoveRoute: (routeId, question) =>
              ConnectionsSettingsMessage.PressedRemoveRoute({
                environmentId,
                routeId,
                question,
              }),
            onPairDirectly: (routeId) =>
              ConnectionsSettingsMessage.PressedPairDirectly({ environmentId, routeId }),
          },
          m,
        );
      };
      // apps/web: with any pinned, "Pinned" heads the list and "Other environments" the rest.
      const savedRows = (list: ReadonlyArray<Environments.EnvironmentEntry>) => {
        const anyPinned = list.some((env) => env.pinned === true);
        return list.flatMap((env, index) => [
          anyPinned && index === 0
            ? savedHeading(
                h,
                "pinned-heading",
                m(msg({ context: "section heading for pinned environments" })`Pinned`),
              )
            : null,
          anyPinned && isPinnedSectionBoundary(list, index, (entry) => entry.pinned === true)
            ? savedHeading(
                h,
                "other-heading",
                m(
                  msg({ context: "section heading for unpinned environments" })`Other environments`,
                ),
              )
            : null,
          savedRow(env),
        ]);
      };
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
          titleAction: model.roomForMap ? ViewSwitch(h, model.view, m) : null,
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
                  graph: mapGraph,
                  stacks: fleetStacks(mapGraph, new Set(model.expandedStacks)),
                  environments: model.environments,
                  selection: model.mapFocus,
                  ticked: new Set(model.ticked),
                  query: model.mapQuery,
                  zoom: model.zoom,
                  panX: model.panX,
                  panY: model.panY,
                  helpOpen: model.helpOpen,
                  drag: model.linkDrag,
                  dropped: model.dropped,
                  droppedMenuOpen: model.droppedMenuOpen,
                  forgetting: model.forgettingEdge,
                  stackQuery: model.stackQuery,
                  connectProblem:
                    cloud && connectProblem !== null
                      ? {
                          message: connectProblem,
                          onRetry: ConnectionsSettingsMessage.PressedRetryConnectDiscovery(),
                        }
                      : null,
                  onSelect: (focus) => ConnectionsSettingsMessage.SelectedMapFocus({ focus }),
                  onTick: (ids) => ConnectionsSettingsMessage.TickedMapNodes({ ids: [...ids] }),
                  roving: model.mapRoving,
                  onRove: (id) => ConnectionsSettingsMessage.RovedMap({ id }),
                  onArrow: (id, direction) =>
                    ConnectionsSettingsMessage.PressedMapArrow({ id, direction }),
                  onLink: (sourceId, targetId) =>
                    ConnectionsSettingsMessage.PressedMapLink({ sourceId, targetId }),
                  onLinkSeveral: (sourceId) =>
                    ConnectionsSettingsMessage.PressedMapLinkSeveral({ sourceId }),
                  onLinkOne: (sourceId, targetId) =>
                    ConnectionsSettingsMessage.PressedMapLinkOne({ sourceId, targetId }),
                  onDragStart: (sourceId) =>
                    ConnectionsSettingsMessage.StartedLinkDrag({ sourceId }),
                  onDragOver: (targetId) =>
                    ConnectionsSettingsMessage.DraggedLinkOver({ targetId }),
                  onDragEnd: ConnectionsSettingsMessage.EndedLinkDrag(),
                  onDismissDropped: ConnectionsSettingsMessage.DismissedDropped(),
                  onDroppedMenu: (open) => ConnectionsSettingsMessage.ToggledDroppedMenu({ open }),
                  onToggleStack: (stackId) => ConnectionsSettingsMessage.ToggledStack({ stackId }),
                  onStackQuery: (value) => ConnectionsSettingsMessage.ChangedStackQuery({ value }),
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
                  onForget: (edge) =>
                    ConnectionsSettingsMessage.PressedForgetEdge({
                      edgeId: edge.id,
                      source: edge.sourceEnvironmentId,
                      environmentId: edge.link.environmentId,
                    }),
                  onLinkBack: (edge) =>
                    ConnectionsSettingsMessage.PressedMapLinkOne({
                      sourceId: edge.to,
                      targetId: edge.from,
                    }),
                  onAddEnvironment: (target) =>
                    ConnectionsSettingsMessage.PressedMapAddEnvironment(target),
                  onReconnect: (environmentId) =>
                    ConnectionsSettingsMessage.PressedRetry({ environmentId }),
                  onReload: ConnectionsSettingsMessage.PressedReloadPage(),
                  versionOf: (environmentId) =>
                    model.environments.some(
                      (entry) => entry.environmentId === environmentId && entry.primary,
                    )
                      ? model.primaryVersion
                      : (model.machines[environmentId]?.version ?? null),
                  renderSaved: (environmentId) => {
                    const env = listed.find((entry) => entry.environmentId === environmentId);
                    return env === undefined ? null : savedRow(env);
                  },
                  renderConnect: (environmentId) =>
                    cloud
                      ? CloudEnvironmentConnectRows(h, {
                          key: `connect-machine:${environmentId}`,
                          props: { only: environmentId },
                        })
                      : null,
                  m,
                })
              : cloud
                ? [
                    ...savedRows(listed),
                    CloudEnvironmentConnectRows(h, { props: { empty: "remote-environments" } }),
                  ]
                : saved.length === 0
                  ? [
                      ...savedRows(listed),
                      Empty(h, {
                        title: m(msg("No saved remote environments")),
                        description: m(msg("Click “Add environment” to pair another environment.")),
                        icon: LucideIcon(h, ChevronsLeftRightEllipsis, { size: 18 }),
                        size: "list",
                      }),
                    ]
                  : savedRows(listed),
        }),
        ...(model.view === "list" ? linkedSections : []),
        LoadBalancingSection(h, {
          machines: balanced,
          enabled: model.loadBalancingEnabled,
          weights: model.loadBalancingWeights,
          open: model.folds.includes("load-balancing"),
          onToggleOpen: ConnectionsSettingsMessage.ToggledFold({ fold: "load-balancing" }),
          onSetEnabled: (enabled) => ConnectionsSettingsMessage.ToggledLoadBalancing({ enabled }),
          onPick: (environmentId, weight) =>
            ConnectionsSettingsMessage.PickedLoadPreference({ environmentId, weight }),
          openPreference: model.loadPreferenceOpen,
          onOpenPreference: (environmentId) =>
            ConnectionsSettingsMessage.ToggledLoadPreferenceMenu({ environmentId }),
          loaded: model.loadBalancingLoaded,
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
        model.renaming
          ? RenameEnvironmentDialog(
              h,
              {
                target: renameTargetOf(model, model.renaming.environmentId),
                draft: model.renaming.draft,
                saving: model.renaming.saving,
                onChange: (value) => ConnectionsSettingsMessage.ChangedRenameLabel({ value }),
                onSave: ConnectionsSettingsMessage.PressedSaveRename(),
                onClose: ConnectionsSettingsMessage.RequestedCloseRename(),
              },
              m,
            )
          : null,
        model.linkSeveral === null
          ? null
          : ((request) => {
              const source = request.source;
              const sourceEntry = model.environments.find((entry) =>
                source === null ? entry.primary : entry.environmentId === source,
              );
              const links =
                source === null
                  ? AsyncResult.isSuccess(peerLinks)
                    ? peerLinks.value.map((link) => link.environmentId)
                    : null
                  : (Option.getOrNull(
                      Option.flatMap(h.queries.hostLinks.get({ environmentId: source }), (entry) =>
                        AsyncResult.value(entry.result),
                      ),
                    )?.map((link) => link.environmentId) ?? null);
              return LinkSeveralDialog(h, {
                key: `link-several:${source ?? "primary"}`,
                props: {
                  sourceLabel: sourceEntry?.label ?? null,
                  sourceEnvironmentId: sourceEntry?.primary === true ? null : source,
                  linked: links,
                  preset: request.preset,
                  presetOnly: request.presetOnly,
                  linkBack:
                    sourceEntry === undefined ? null : linkBackFor(sourceEntry.environmentId),
                },
                onEmit: () => ConnectionsSettingsMessage.ClosedLinkSeveral(),
              });
            })(model.linkSeveral),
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
                    : unsavedDiscoveredSshHosts(model.sshHosts, model.environments),
                error: model.sshHostsError,
              },
              primaryKeybindings,
              h.reads.desktop,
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
      GetHostPeerLinks.layer,
      GetSessionGrants.layer,
      GetFleetMachines.layer,
      ReadConnectPrefill.layer,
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
      ReloadPage.layer,
      CopyConnectionText.layer,
      SetEnvironmentEnabled.layer,
      SetEnvironmentPinned.layer,
      RemoveEnvironmentRoute.layer,
      ReorderEnvironmentRoutes.layer,
      PairRouteDirectly.layer,
      RenameEnvironment.layer,
      LoadSessionGrants.layer,
      SetEnvironmentIcon.layer,
      SetPullRequestRouting.layer,
      UpdateLoadBalancing.layer,
    ]),
  );
