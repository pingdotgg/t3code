import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const DisplayText = Schema.String.check(Schema.isMaxLength(1024));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const Generation = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const ComputerUseAccessLevel = Schema.Literals(["view", "control"]);
export type ComputerUseAccessLevel = typeof ComputerUseAccessLevel.Type;

export const ComputerUseCallerKind = Schema.Literals(["native-codey", "external-stdio"]);
export type ComputerUseCallerKind = typeof ComputerUseCallerKind.Type;

export const ComputerUseCaller = Schema.Struct({
  sessionId: Id,
  kind: ComputerUseCallerKind,
  label: DisplayText,
  threadId: Schema.optionalKey(Id),
  clientName: Schema.optionalKey(DisplayText),
});
export type ComputerUseCaller = typeof ComputerUseCaller.Type;

export const ComputerUseTargetWindow = Schema.Struct({
  pid: PositiveInt,
  processStartTimeMs: Schema.Finite.check(Schema.isGreaterThan(0)),
  bundleId: Id,
  appName: DisplayText,
  windowId: PositiveInt,
  title: DisplayText,
});
export type ComputerUseTargetWindow = typeof ComputerUseTargetWindow.Type;

const deniedBundleId =
  /^(?:io\.github\.yaoshining\.y3code|com\.t3tools\.|com\.raphaelamorim\.rio|org\.kde\.konsole|com\.agilebits\.|co\.zeit\.hyper)/iu;
const deniedAppIdentity =
  /terminal|iterm|warp|ghostty|alacritty|kitty|wezterm|hyper|tabby|konsole|xterm|powershell|systempreferences|settings|keychainaccess|password|1pass|bitwarden|keepass|dashlane|lastpass|enpass|protonpass|nordpass|screensharing|simulator|remotedesktop|y3code|t3code|computerusehost/u;
const normalizeAppIdentity = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/gu, "");

export const isComputerUseDenylisted = ({ bundleId, appName }: ComputerUseTargetWindow) =>
  deniedBundleId.test(bundleId.trim()) ||
  deniedAppIdentity.test(normalizeAppIdentity(bundleId)) ||
  deniedAppIdentity.test(normalizeAppIdentity(appName)) ||
  /^rio(?:beta|nightly|dev|preview|[0-9]+)?$/u.test(normalizeAppIdentity(appName));

export const ComputerUseActionEffect = Schema.Literals(["confirmed", "refused", "unconfirmed"]);
export type ComputerUseActionEffect = typeof ComputerUseActionEffect.Type;

export const ComputerUseErrorCode = Schema.Literals([
  "DISABLED",
  "UNSUPPORTED_PLATFORM",
  "UNAVAILABLE_HOST",
  "PERMISSION_DENIED",
  "UNAPPROVED_SESSION",
  "UNAPPROVED_TARGET",
  "INSUFFICIENT_SCOPE",
  "DENYLISTED_TARGET",
  "STALE_TARGET",
  "STALE_ELEMENT",
  "BUSY_IN_FLIGHT",
  "REVOKED_OR_STOPPED",
  "UNSUPPORTED_BACKGROUND_ACTION",
  "INVALID_INPUT",
  "PAIRING_REQUIRED",
  "PAIRING_INVALID",
]);
export type ComputerUseErrorCode = typeof ComputerUseErrorCode.Type;

export const ComputerUsePermissionKind = Schema.Literals(["accessibility", "screenRecording"]);
export type ComputerUsePermissionKind = typeof ComputerUsePermissionKind.Type;

export const ComputerUsePermissionsState = Schema.Struct({
  accessibility: Schema.Boolean,
  screenRecording: Schema.Boolean,
  responsibleBundleId: Schema.NullOr(Id),
  responsiblePid: Schema.NullOr(PositiveInt),
  checkedAt: IsoDateTime,
});
export type ComputerUsePermissionsState = typeof ComputerUsePermissionsState.Type;

export const ComputerUseGrantSummary = Schema.Struct({
  grantId: Id,
  generation: Generation,
  caller: ComputerUseCaller,
  target: ComputerUseTargetWindow,
  accessLevel: ComputerUseAccessLevel,
  grantedAt: IsoDateTime,
  activeAction: Schema.NullOr(Schema.Literals(["getWindowState", "clickControl", "enterText"])),
});
export type ComputerUseGrantSummary = typeof ComputerUseGrantSummary.Type;

export const ComputerUseApprovalRequest = Schema.Struct({
  requestId: Id,
  caller: ComputerUseCaller,
  requestedAccessLevel: ComputerUseAccessLevel,
  reason: DisplayText,
  createdAt: IsoDateTime,
  disclosureRequired: Schema.Literal(true),
});
export type ComputerUseApprovalRequest = typeof ComputerUseApprovalRequest.Type;

export const ComputerUseExternalPairingState = Schema.Struct({
  activeCodeExpiresAt: Schema.NullOr(IsoDateTime),
  activeConnections: Schema.Array(
    Schema.Struct({ sessionId: Id, clientName: DisplayText, connectedAt: IsoDateTime }),
  ),
});
export type ComputerUseExternalPairingState = typeof ComputerUseExternalPairingState.Type;

export const ComputerUseHostCapabilities = Schema.Struct({
  supportsObserve: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  supportsControl: Schema.Boolean,
});
export type ComputerUseHostCapabilities = typeof ComputerUseHostCapabilities.Type;

export const ComputerUseSnapshot = Schema.Struct({
  supported: Schema.Boolean,
  unsupportedReason: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  hostConnected: Schema.Boolean,
  supportsObserve: Schema.Boolean,
  supportsControl: Schema.Boolean,
  permissions: Schema.NullOr(ComputerUsePermissionsState),
  pendingRequest: Schema.NullOr(ComputerUseApprovalRequest),
  activeGrant: Schema.NullOr(ComputerUseGrantSummary),
  stopPending: Schema.Boolean,
  externalPairing: ComputerUseExternalPairingState,
});
export type ComputerUseSnapshot = typeof ComputerUseSnapshot.Type;

export const ComputerUseWindowCandidate = ComputerUseTargetWindow;
export type ComputerUseWindowCandidate = typeof ComputerUseWindowCandidate.Type;

export const ComputerUseElementSummary = Schema.Struct({
  refId: Id,
  role: Id,
  subrole: Schema.optionalKey(Id),
  label: Schema.optionalKey(DisplayText),
  enabled: Schema.Boolean,
  focused: Schema.optionalKey(Schema.Boolean),
  actionNames: Schema.Array(Id),
  editable: Schema.Boolean,
});
export type ComputerUseElementSummary = typeof ComputerUseElementSummary.Type;

export const isComputerUseSecureElement = ({
  role,
  subrole,
  label,
}: Pick<ComputerUseElementSummary, "role" | "subrole" | "label">) =>
  /secure|password|passcode|pin entry|verification code|one.time code/iu.test(
    `${role} ${subrole ?? ""} ${label ?? ""}`,
  );

export const ComputerUseWindowStateResult = Schema.Struct({
  snapshotId: Id,
  target: ComputerUseTargetWindow,
  elements: Schema.Array(ComputerUseElementSummary),
  screenshotBase64: Schema.optionalKey(Schema.String),
  screenshotMimeType: Schema.optionalKey(Schema.Literal("image/png")),
});
export type ComputerUseWindowStateResult = typeof ComputerUseWindowStateResult.Type;

export const ComputerUseActionResult = Schema.Struct({
  effect: ComputerUseActionEffect,
  message: Schema.String,
  readback: Schema.optionalKey(ComputerUseWindowStateResult),
});
export type ComputerUseActionResult = typeof ComputerUseActionResult.Type;

export const ComputerUseApproveRequestInput = Schema.Struct({
  requestId: Id,
  target: ComputerUseTargetWindow,
  accessLevel: ComputerUseAccessLevel,
  disclosureAcknowledged: Schema.Literal(true),
});
export type ComputerUseApproveRequestInput = typeof ComputerUseApproveRequestInput.Type;

export const ComputerUseDenyRequestInput = Schema.Struct({
  requestId: Id,
  reason: Schema.optionalKey(DisplayText),
});
export type ComputerUseDenyRequestInput = typeof ComputerUseDenyRequestInput.Type;

export const ComputerUseMintExternalPairingResult = Schema.Struct({
  code: Id,
  expiresAt: IsoDateTime,
  commandHint: Schema.String,
});
export type ComputerUseMintExternalPairingResult = typeof ComputerUseMintExternalPairingResult.Type;

export const ComputerUseRequestAccessInput = Schema.Struct({
  requestedAccessLevel: ComputerUseAccessLevel,
  reason: DisplayText,
});
export type ComputerUseRequestAccessInput = typeof ComputerUseRequestAccessInput.Type;

export const ComputerUseGetWindowStateInput = Schema.Struct({
  screenshot: Schema.optionalKey(Schema.Boolean),
});
export type ComputerUseGetWindowStateInput = typeof ComputerUseGetWindowStateInput.Type;

export const ComputerUseClickControlInput = Schema.Struct({ snapshotId: Id, refId: Id });
export type ComputerUseClickControlInput = typeof ComputerUseClickControlInput.Type;

export const ComputerUseEnterTextInput = Schema.Struct({
  ...ComputerUseClickControlInput.fields,
  text: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
    Schema.makeFilter((text) => !text.includes("\0")),
  ),
});
export type ComputerUseEnterTextInput = typeof ComputerUseEnterTextInput.Type;

export const ComputerUseHostGetWindowStateInput = Schema.Struct({
  generation: Generation,
  target: ComputerUseTargetWindow,
  screenshot: Schema.Boolean,
});
export type ComputerUseHostGetWindowStateInput = typeof ComputerUseHostGetWindowStateInput.Type;

export const ComputerUseHostClickControlInput = Schema.Struct({
  generation: Generation,
  target: ComputerUseTargetWindow,
  ...ComputerUseClickControlInput.fields,
});
export type ComputerUseHostClickControlInput = typeof ComputerUseHostClickControlInput.Type;

export const ComputerUseHostEnterTextInput = Schema.Struct({
  ...ComputerUseHostClickControlInput.fields,
  text: ComputerUseEnterTextInput.fields.text,
});
export type ComputerUseHostEnterTextInput = typeof ComputerUseHostEnterTextInput.Type;

// Stop revokes generations through this value, inclusive. The next grant uses a higher generation.
export const ComputerUseHostStopInput = Schema.Struct({ generation: Generation });
export type ComputerUseHostStopInput = typeof ComputerUseHostStopInput.Type;

function method<const Name extends string, Params extends Schema.Top, Result extends Schema.Top>(
  name: Name,
  params: Params,
  result: Result,
) {
  const operation = Schema.Literal(name);
  return {
    request: Schema.Struct({ type: Schema.Literal("request"), id: Id, method: operation, params }),
    response: Schema.Struct({
      type: Schema.Literal("response"),
      id: Id,
      method: operation,
      outcome: Schema.Union([
        Schema.Struct({ ok: Schema.Literal(true), result }),
        Schema.Struct({ ok: Schema.Literal(false), code: ComputerUseErrorCode }),
      ]),
    }),
  };
}

// Host must recheck generation, full window identity, permissions and live element safety at delivery.
// Text is plain AX input, never a key sequence. Only return window-scoped screenshots and never use
// AX values as labels. Stop acknowledges only once the old worker cannot deliver any more input.
const hostMethods = [
  method("checkPermissions", Schema.Null, ComputerUsePermissionsState),
  method("listWindows", Schema.Null, Schema.Array(ComputerUseWindowCandidate)),
  method("getWindowState", ComputerUseHostGetWindowStateInput, ComputerUseWindowStateResult),
  method("clickControl", ComputerUseHostClickControlInput, ComputerUseActionEffect),
  method("enterText", ComputerUseHostEnterTextInput, ComputerUseActionEffect),
  method("stopAndResetWorker", ComputerUseHostStopInput, Schema.Null),
] as const;

const ping = method(
  "ping",
  Schema.Null,
  Schema.Struct({
    pong: Schema.Literal(true),
    generation: Generation,
    verifiedMode: Schema.Literals(["developer-id", "ad-hoc-protected", "probe-only"]),
  }),
);

export const ComputerUseHostRequest = Schema.Union(
  [...hostMethods, ping].map((entry) => entry.request),
);
export type ComputerUseHostRequest = typeof ComputerUseHostRequest.Type;
export const ComputerUseHostResponse = Schema.Union(
  [...hostMethods, ping].map((entry) => entry.response),
);
export type ComputerUseHostResponse = typeof ComputerUseHostResponse.Type;

// This direction is local Desktop Main -> Server. Host requests travel in the opposite direction.
// Correlate replies by id and method. Never log frame payloads or decode errors that embed them.
const desktopMethods = [
  method("getState", Schema.Null, ComputerUseSnapshot),
  method("setEnabled", Schema.Struct({ enabled: Schema.Boolean }), ComputerUseSnapshot),
  method("refreshPermissions", Schema.Null, ComputerUseSnapshot),
  method("listEligibleWindows", Schema.Null, Schema.Array(ComputerUseWindowCandidate)),
  method("approveRequest", ComputerUseApproveRequestInput, ComputerUseSnapshot),
  method("denyRequest", ComputerUseDenyRequestInput, ComputerUseSnapshot),
  method("stop", Schema.Null, ComputerUseSnapshot),
  method("mintExternalPairing", Schema.Null, ComputerUseMintExternalPairingResult),
  method("revokeExternalSession", Schema.Struct({ sessionId: Id }), ComputerUseSnapshot),
  method("hostConnected", Schema.NullOr(ComputerUseHostCapabilities), ComputerUseSnapshot),
  method("hostDisconnected", Schema.Null, ComputerUseSnapshot),
] as const;

export const ComputerUseDesktopRequest = Schema.Union(desktopMethods.map((entry) => entry.request));
export type ComputerUseDesktopRequest = typeof ComputerUseDesktopRequest.Type;
export const ComputerUseDesktopResponse = Schema.Union(
  desktopMethods.map((entry) => entry.response),
);
export type ComputerUseDesktopResponse = typeof ComputerUseDesktopResponse.Type;
export const ComputerUseStateChanged = Schema.Struct({
  type: Schema.Literal("stateChanged"),
  snapshot: ComputerUseSnapshot,
});
export type ComputerUseStateChanged = typeof ComputerUseStateChanged.Type;

export const ComputerUseDesktopToServerMessage = Schema.Union([
  ComputerUseDesktopRequest,
  ...hostMethods.map((entry) => entry.response),
]);
export type ComputerUseDesktopToServerMessage = typeof ComputerUseDesktopToServerMessage.Type;
export const ComputerUseServerToDesktopMessage = Schema.Union([
  ComputerUseDesktopResponse,
  ...hostMethods.map((entry) => entry.request),
  ComputerUseStateChanged,
]);
export type ComputerUseServerToDesktopMessage = typeof ComputerUseServerToDesktopMessage.Type;
