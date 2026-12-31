import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PreviewTabId } from "./preview.ts";
import { PreviewAutomationClientId, PreviewAutomationRequest } from "./previewAutomation.ts";

/**
 * The newest protocol this build speaks. An extension and an environment update on their own
 * schedules, so each says its newest in hello / welcome and both speak the lower one.
 */
export const EXTERNAL_BROWSER_PROTOCOL_VERSION = 1;
/** The oldest protocol this build still speaks; a peer below it is told to update. */
export const EXTERNAL_BROWSER_MIN_PROTOCOL_VERSION = 1;
/** Closes a browser socket whose extension speaks only protocols this environment has dropped. */
export const EXTERNAL_BROWSER_OUTDATED_CLOSE_CODE = 4426;
export const EXTERNAL_BROWSER_WS_ROUTE = "/api/preview/external/ws";
/** The `browserHostId` that names T3's own preview instead of a connected browser. */
export const BUILTIN_BROWSER_HOST_ID = "builtin";

const EXTERNAL_BROWSER_TAB_ID_PREFIX = "ext:";

/** External browsers mint their tab ids under this prefix, so a tab id alone says where it lives. */
export const isExternalBrowserTabId = (tabId: string): boolean =>
  tabId.startsWith(EXTERNAL_BROWSER_TAB_ID_PREFIX);

const EXTERNAL_BROWSER_STREAM_PREFIX = "external-browser:";

/** The surface media stream that carries the live view of one tab of one of the user's browsers. */
export const externalBrowserStreamId = (clientId: string, tabId: string) =>
  `${EXTERNAL_BROWSER_STREAM_PREFIX}${clientId}:${tabId}`;

/** Whether a surface media stream shows the user's own browser, which takes preview access to watch. */
export const isExternalBrowserStreamId = (streamId: string): boolean =>
  streamId.startsWith(EXTERNAL_BROWSER_STREAM_PREFIX);

const FRAME_MARK = 1;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface ExternalBrowserFrame {
  readonly tabId: string;
  readonly width: number;
  readonly height: number;
  readonly jpeg: Uint8Array;
}

/**
 * One picture of a tab, as the browser sends it on its socket: a binary message, so no picture
 * is ever text. `u8 mark | u8 tabIdLength | tabId | u16be width | u16be height | JPEG`.
 */
export const encodeExternalBrowserFrame = (frame: ExternalBrowserFrame): Uint8Array => {
  const tabId = textEncoder.encode(frame.tabId);
  const message = new Uint8Array(6 + tabId.byteLength + frame.jpeg.byteLength);
  const view = new DataView(message.buffer);
  message[0] = FRAME_MARK;
  message[1] = tabId.byteLength;
  message.set(tabId, 2);
  view.setUint16(2 + tabId.byteLength, frame.width);
  view.setUint16(4 + tabId.byteLength, frame.height);
  message.set(frame.jpeg, 6 + tabId.byteLength);
  return message;
};

export const decodeExternalBrowserFrame = (
  message: Uint8Array,
): ExternalBrowserFrame | undefined => {
  const tabIdLength = message[1];
  if (message[0] !== FRAME_MARK || tabIdLength === undefined) return undefined;
  const header = 6 + tabIdLength;
  if (message.byteLength <= header) return undefined;
  const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
  return {
    tabId: textDecoder.decode(message.subarray(2, 2 + tabIdLength)),
    width: view.getUint16(2 + tabIdLength),
    height: view.getUint16(4 + tabIdLength),
    jpeg: message.subarray(header),
  };
};

export const ExternalBrowserOriginDecision = Schema.Literals([
  "allow-thread",
  "allow-always",
  "deny",
]);
export type ExternalBrowserOriginDecision = typeof ExternalBrowserOriginDecision.Type;

export const ExternalBrowserTabSummary = Schema.Struct({
  tabId: PreviewTabId,
  /** `null` for a tab the user handed over that no thread has taken yet. */
  threadId: Schema.NullOr(ThreadId),
  /** A tab of the user's own that they handed to an agent, rather than one an agent opened. */
  handedOver: Schema.Boolean,
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
  visible: Schema.Boolean,
  /** `you` while the agent waits for the user to act in the tab. Absent reads as the agent. */
  controller: Schema.optional(Schema.Literals(["agent", "you"])),
  /** What the agent asked the user to do, while they have the tab. */
  handoffReason: Schema.optional(Schema.String),
});
export type ExternalBrowserTabSummary = typeof ExternalBrowserTabSummary.Type;

const originApprovalFields = {
  approvalId: TrimmedNonEmptyString,
  threadId: ThreadId,
  tabId: PreviewTabId,
  origin: TrimmedNonEmptyString,
  url: Schema.String,
  requestedAt: Schema.String,
};

/** A site the agent wants to reach in the user's browser, waiting for the user's answer. */
export const ExternalBrowserOriginApproval = Schema.Struct({
  ...originApprovalFields,
  clientId: PreviewAutomationClientId,
});
export type ExternalBrowserOriginApproval = typeof ExternalBrowserOriginApproval.Type;

export const ExternalBrowserHostSummary = Schema.Struct({
  /** Given by the environment, and the same for as long as the browser stays paired. */
  clientId: PreviewAutomationClientId,
  /** The paired session serving this browser; revoking it disconnects the browser. */
  sessionId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  browserName: TrimmedNonEmptyString,
  os: TrimmedNonEmptyString,
  /** Whether the browser runs on the environment's machine, so `localhost` means the same there. */
  loopbackShared: Schema.Boolean,
  /**
   * The browser's own id for itself, the same in every environment it is paired with. Another
   * environment can claim it, so it only groups what clients show.
   */
  instanceId: Schema.optional(TrimmedNonEmptyString),
  /** The browser product, where `browserName` may be a name the user chose. */
  productName: Schema.optional(TrimmedNonEmptyString),
  connectedAt: Schema.String,
  tabs: Schema.Array(ExternalBrowserTabSummary),
  pendingApprovals: Schema.Array(ExternalBrowserOriginApproval),
});
export type ExternalBrowserHostSummary = typeof ExternalBrowserHostSummary.Type;

/** A paired browser that is not connected now: closed, or asleep, as Safari's extension often is. */
export const ExternalBrowserOfflineHost = Schema.Struct({
  clientId: PreviewAutomationClientId,
  sessionId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  browserName: TrimmedNonEmptyString,
  os: TrimmedNonEmptyString,
  loopbackShared: Schema.Boolean,
  instanceId: Schema.optional(TrimmedNonEmptyString),
  productName: Schema.optional(TrimmedNonEmptyString),
  lastSeenAt: Schema.String,
});
export type ExternalBrowserOfflineHost = typeof ExternalBrowserOfflineHost.Type;

export const ExternalBrowserThreadBinding = Schema.Struct({
  threadId: ThreadId,
  clientId: PreviewAutomationClientId,
});
export type ExternalBrowserThreadBinding = typeof ExternalBrowserThreadBinding.Type;

export const ExternalBrowserStateSnapshot = Schema.Struct({
  hosts: Schema.Array(ExternalBrowserHostSummary),
  /** Browsers paired by a session that is still active, while they are not connected. */
  offlineHosts: Schema.optional(Schema.Array(ExternalBrowserOfflineHost)),
  /**
   * Threads bound to a browser. A binding whose `clientId` is missing from `hosts` names a
   * browser that is offline; a thread that chose the built-in preview is not listed.
   */
  threadBindings: Schema.Array(ExternalBrowserThreadBinding),
});
export type ExternalBrowserStateSnapshot = typeof ExternalBrowserStateSnapshot.Type;

export const ExternalBrowserEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: ExternalBrowserStateSnapshot,
  }),
]);
export type ExternalBrowserEvent = typeof ExternalBrowserEvent.Type;

export const ExternalBrowserBindThreadInput = Schema.Struct({
  threadId: ThreadId,
  /**
   * `null` chooses the built-in preview for the thread, which then stays there even when the
   * user's browser is the default for new threads.
   */
  clientId: Schema.NullOr(PreviewAutomationClientId),
});
export type ExternalBrowserBindThreadInput = typeof ExternalBrowserBindThreadInput.Type;

export const ExternalBrowserResolveOriginApprovalInput = Schema.Struct({
  clientId: PreviewAutomationClientId,
  approvalId: TrimmedNonEmptyString,
  decision: ExternalBrowserOriginDecision,
});
export type ExternalBrowserResolveOriginApprovalInput =
  typeof ExternalBrowserResolveOriginApprovalInput.Type;

export class ExternalBrowserHostNotConnectedError extends Schema.TaggedError<ExternalBrowserHostNotConnectedError>()(
  "ExternalBrowserHostNotConnectedError",
  { clientId: PreviewAutomationClientId },
) {
  override get message(): string {
    return `Browser '${this.clientId}' is not connected.`;
  }
}

/** Refuses what needs the user's own browsers while Labs has them off in this environment. */
export class ExternalBrowsersDisabledError extends Schema.TaggedError<ExternalBrowsersDisabledError>()(
  "ExternalBrowsersDisabledError",
  {},
) {
  override get message(): string {
    return "Using your own browsers is turned off in this environment. Turn it on in Settings → Labs.";
  }
}

/** The browser families the extension is built for. Brave, Edge and Arc are Chromium; Zen is Firefox. */
export const ExternalBrowserTarget = Schema.Literals(["chromium", "firefox", "safari"]);
export type ExternalBrowserTarget = typeof ExternalBrowserTarget.Type;

const EXTERNAL_BROWSER_EXTENSION_ROUTE = "/api/preview/external/extension";

/** Where an environment serves the extension as a zip. It is public: fetching it needs no session. */
export const externalBrowserExtensionArchivePath = (target: ExternalBrowserTarget) =>
  `${EXTERNAL_BROWSER_EXTENSION_ROUTE}/${target}.zip` as const;

/**
 * Where an environment serves a shell script that downloads and unpacks the extension on the
 * machine that runs it: `curl -fsSL <origin><path> | sh`. For a browser on another machine.
 */
export const externalBrowserInstallScriptPath = (target: ExternalBrowserTarget) =>
  `${EXTERNAL_BROWSER_EXTENSION_ROUTE}/install-${target}.sh` as const;

export const ExternalBrowserInstallInput = Schema.Struct({ target: ExternalBrowserTarget });
export type ExternalBrowserInstallInput = typeof ExternalBrowserInstallInput.Type;

export const ExternalBrowserInstallResult = Schema.Struct({
  target: ExternalBrowserTarget,
  /** The unpacked extension on the environment's machine, for the browser to load. */
  directory: TrimmedNonEmptyString,
  /**
   * Safari only: the T3 Code app on that machine carries the extension, so Safari lists it in
   * Settings > Extensions and `directory` is the app extension inside the app.
   */
  inApp: Schema.optionalKey(Schema.Boolean),
});
export type ExternalBrowserInstallResult = typeof ExternalBrowserInstallResult.Type;

export class ExternalBrowserInstallError extends Schema.TaggedError<ExternalBrowserInstallError>()(
  "ExternalBrowserInstallError",
  {
    target: ExternalBrowserTarget,
    /**
     * `notBundled`: this build of the server was made without the extension. `folderInUse`:
     * `directory` holds something else, which an install would have to delete.
     */
    reason: Schema.Literals(["notBundled", "folderInUse", "writeFailed"]),
    directory: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "folderInUse") {
      return `${this.directory ?? "The extension's folder"} holds files T3 Code did not put there. Move them elsewhere, then install again.`;
    }
    return this.reason === "notBundled"
      ? `This build of T3 Code does not include the ${this.target} extension.`
      : `The ${this.target} extension could not be written to disk.`;
  }
}

export const ExternalBrowserWsHelloMessage = Schema.Struct({
  type: Schema.Literal("hello"),
  protocolVersion: Schema.Int,
  /**
   * Chosen by the browser and kept across reconnects. The environment derives the host's
   * `clientId` from it and the paired session, so thread bindings keep naming that browser.
   */
  clientId: PreviewAutomationClientId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  browserName: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  /** The user chose `browserName`, so the environment keeps it rather than naming the app itself. */
  named: Schema.optional(Schema.Boolean),
  /** What the extension takes the browser for, sent where `browserName` is the user's choice. */
  productName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  os: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  loopbackShared: Schema.optional(Schema.Boolean),
  /** Includes operations a newer extension added, which this environment never asks for. */
  supportedOperations: Schema.Array(Schema.String),
});

/** The browser's whole state; each one replaces the last. */
export const ExternalBrowserWsStateMessage = Schema.Struct({
  type: Schema.Literal("state"),
  tabs: Schema.Array(ExternalBrowserTabSummary),
  pendingApprovals: Schema.Array(Schema.Struct(originApprovalFields)),
});

export const ExternalBrowserWsResponseMessage = Schema.Struct({
  type: Schema.Literal("response"),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  /**
   * The page the tab is on after the operation, added to an object result that has no `url`.
   * Leave it out for `evaluate`, whose result is the page's own value.
   */
  url: Schema.optional(Schema.String),
  error: Schema.optional(
    Schema.Struct({
      _tag: TrimmedNonEmptyString,
      message: Schema.String,
      detail: Schema.optional(Schema.Unknown),
    }),
  ),
});

/** Why a tab that is being watched has no picture to send. */
export const ExternalBrowserWsStreamStatusMessage = Schema.Struct({
  type: Schema.Literal("streamStatus"),
  tabId: PreviewTabId,
  /** `occluded`: the tab is not the one its window shows. `paused`: the user has the tab. */
  state: Schema.Literals(["occluded", "paused", "unavailable"]),
  detail: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
});

export const ExternalBrowserWsClientMessage = Schema.Union([
  ExternalBrowserWsHelloMessage,
  Schema.Struct({ type: Schema.Literal("ping") }),
  Schema.Struct({ type: Schema.Literal("pong") }),
  ExternalBrowserWsStateMessage,
  ExternalBrowserWsResponseMessage,
  ExternalBrowserWsStreamStatusMessage,
]);
export type ExternalBrowserWsClientMessage = typeof ExternalBrowserWsClientMessage.Type;

export const ExternalBrowserWsServerMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("welcome"),
    /** The protocol both sides speak: the lower of the browser's and the environment's newest. */
    protocolVersion: Schema.Int,
    environmentId: EnvironmentId,
    sessionId: TrimmedNonEmptyString,
    /**
     * The extension build in the folders this environment installed on its machine and keeps
     * current. An extension loaded from one of them reloads itself when it is older.
     */
    extensionVersion: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
  Schema.Struct({ type: Schema.Literal("pong") }),
  Schema.Struct({
    type: Schema.Literal("request"),
    request: PreviewAutomationRequest,
  }),
  Schema.Struct({
    type: Schema.Literal("originDecision"),
    approvalId: TrimmedNonEmptyString,
    decision: ExternalBrowserOriginDecision,
  }),
  /** Sent when the first viewer of a tab arrives and when the last one leaves. */
  Schema.Struct({
    type: Schema.Literal("stream"),
    tabId: PreviewTabId,
    enabled: Schema.Boolean,
  }),
  /** The picture arrived. The browser sends the next only then, so a slow link holds one. */
  Schema.Struct({ type: Schema.Literal("frameAck"), tabId: PreviewTabId }),
]);
export type ExternalBrowserWsServerMessage = typeof ExternalBrowserWsServerMessage.Type;
