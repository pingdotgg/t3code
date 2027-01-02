import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  ExternalBrowserOriginApproval,
  ExternalBrowserOriginDecision,
  ExternalBrowserTabSummary,
} from "@t3tools/contracts/externalBrowser";
import { PreviewTabId } from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

/** The name of the `runtime.Port` the popup opens to the service worker. */
export const POPUP_PORT_NAME = "t3-popup";

/** The setting's name, the same in the popup and in what an agent is told when it is off. */
export const LOCAL_NETWORK_SETTING = "Agents can reach this computer's local network";

export const PopupConnection = Schema.Literals([
  "connecting",
  "connected",
  "offline",
  "revoked",
  /** This browser cannot keep the environment's agents off the local network, as Safari cannot. */
  "unsupported",
  /** The environment dropped every protocol this extension speaks. */
  "extensionOutdated",
  /** The environment speaks only protocols this extension has dropped. */
  "environmentOutdated",
]);
export type PopupConnection = typeof PopupConnection.Type;

const { clientId: _clientId, ...originApprovalFields } = ExternalBrowserOriginApproval.fields;
export const PopupOriginApproval = Schema.Struct(originApprovalFields);
export type PopupOriginApproval = typeof PopupOriginApproval.Type;

export const PopupEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  enabled: Schema.Boolean,
  /** The user lets its agents reach this computer's local network. */
  localNetwork: Schema.Boolean,
  /** Sites the user answered "always allow" for. */
  allowedOrigins: Schema.Array(Schema.String),
  connection: PopupConnection,
  /** The window's active tab is a page the user can hand to this environment's agents. */
  canHandOver: Schema.Boolean,
  tabs: Schema.Array(
    Schema.Struct({
      ...ExternalBrowserTabSummary.fields,
      /** The page's icon, as the browser reports it. */
      favicon: Schema.optionalKey(Schema.String),
    }),
  ),
  pendingApprovals: Schema.Array(PopupOriginApproval),
});
export type PopupEnvironment = typeof PopupEnvironment.Type;

/** Everything the popup draws. The service worker owns it and sends each change. */
export const PopupSnapshot = Schema.Struct({
  /** The user has not agreed yet to what agents can see, and until then nothing else works. */
  asksConsent: Schema.optionalKey(Schema.Boolean),
  /** The name the user gave this browser; without one, T3 Code names it. */
  browserName: Schema.NullOr(Schema.String),
  /** T3 Code on another machine, open in a tab, asking to pair. */
  pairingOffers: Schema.Array(Schema.Struct({ origin: Schema.String })),
  environments: Schema.Array(PopupEnvironment),
});
export type PopupSnapshot = typeof PopupSnapshot.Type;

/** A request the service worker refused, with a sentence the popup shows as is. */
export class PopupRequestError extends Schema.TaggedError<PopupRequestError>()(
  "PopupRequestError",
  { message: Schema.String },
) {}

const environmentTarget = { environmentId: EnvironmentId };
const tabTarget = { tabId: PreviewTabId };

export const PopupRpcs = RpcGroup.make(
  Rpc.make("Snapshot", { payload: Schema.Struct({}), success: PopupSnapshot, stream: true }),
  /** The user agreed to what agents can see and where it goes. */
  Rpc.make("Agree", { payload: Schema.Struct({}) }),
  Rpc.make("PairFromLink", {
    payload: Schema.Struct({ link: Schema.String }),
    error: PopupRequestError,
  }),
  /** Pairs with the T3 Code page in the window's active tab, which only a click in the popup may read. */
  Rpc.make("PairFromActiveTab", { payload: Schema.Struct({}), error: PopupRequestError }),
  Rpc.make("AcceptPairingOffer", {
    payload: Schema.Struct({ origin: Schema.String }),
    error: PopupRequestError,
  }),
  Rpc.make("DismissPairingOffer", { payload: Schema.Struct({ origin: Schema.String }) }),
  Rpc.make("SetEnvironmentEnabled", {
    payload: Schema.Struct({ ...environmentTarget, enabled: Schema.Boolean }),
  }),
  Rpc.make("SetLocalNetwork", {
    payload: Schema.Struct({ ...environmentTarget, allowed: Schema.Boolean }),
  }),
  /** Takes back an "always allow" answer, so the site is asked about again. */
  Rpc.make("ForgetAllowedOrigin", {
    payload: Schema.Struct({ ...environmentTarget, origin: Schema.String }),
  }),
  Rpc.make("RemoveEnvironment", { payload: Schema.Struct(environmentTarget) }),
  /** Names this browser to every environment; an empty name lets T3 Code name it. */
  Rpc.make("SetBrowserName", {
    payload: Schema.Struct({ name: Schema.String.check(Schema.isMaxLength(64)) }),
  }),
  Rpc.make("DecideOrigin", {
    payload: Schema.Struct({
      approvalId: TrimmedNonEmptyString,
      decision: ExternalBrowserOriginDecision,
    }),
  }),
  Rpc.make("FocusAgentTab", { payload: Schema.Struct(tabTarget) }),
  Rpc.make("CloseAgentTab", { payload: Schema.Struct(tabTarget) }),
  /** Gives the window's active tab, one of the user's own, to the environment's agents. */
  Rpc.make("HandOverActiveTab", {
    payload: Schema.Struct(environmentTarget),
    error: PopupRequestError,
  }),
  /** Ends the agent's control of a tab, which stays open as the user's own. */
  Rpc.make("TakeBackAgentTab", { payload: Schema.Struct(tabTarget) }),
);
