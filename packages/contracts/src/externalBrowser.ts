import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PreviewAnnotationPayloadSchema, PreviewAnnotationSubmissionSchema } from "./ipc.ts";
import { PreviewTabId } from "./preview.ts";
import {
  PreviewAutomationClientId,
  PreviewAutomationConnectionId,
  PreviewAutomationOperation,
  PreviewAutomationRequest,
} from "./previewAutomation.ts";

export const EXTERNAL_BROWSER_PROTOCOL_VERSION = 1;
export const EXTERNAL_BROWSER_WS_ROUTE = "/api/preview/external/ws";
export const EXTERNAL_BROWSER_SHARED_HANDOVER_THREAD_ID = "__t3_shared__";

export const ExternalBrowserOriginDecision = Schema.Literals([
  "allow-thread",
  "allow-always",
  "deny",
]);
export type ExternalBrowserOriginDecision = typeof ExternalBrowserOriginDecision.Type;

export const ExternalBrowserControlAction = Schema.Literals([
  "take-control",
  "resume",
  "stop",
  "show-window",
]);
export type ExternalBrowserControlAction = typeof ExternalBrowserControlAction.Type;

export const ExternalBrowserTabSummary = Schema.Struct({
  tabId: PreviewTabId,
  threadId: ThreadId,
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  origin: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
  visible: Schema.Boolean,
  paused: Schema.Boolean,
  incognito: Schema.optional(Schema.Boolean),
  handoffReason: Schema.optional(Schema.NullOr(Schema.String)),
  sharedSessionWith: Schema.optional(Schema.Array(ThreadId)),
  scrollX: Schema.optional(Schema.Number),
  scrollY: Schema.optional(Schema.Number),
});
export type ExternalBrowserTabSummary = typeof ExternalBrowserTabSummary.Type;

export const ExternalBrowserSyncedTab = Schema.Struct({
  url: Schema.String,
  title: Schema.NullOr(Schema.String),
  origin: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
  scrollX: Schema.optional(Schema.Number),
  scrollY: Schema.optional(Schema.Number),
});
export type ExternalBrowserSyncedTab = typeof ExternalBrowserSyncedTab.Type;

export const ExternalBrowserSyncedThread = Schema.Struct({
  threadId: ThreadId,
  sourceClientId: PreviewAutomationClientId,
  sourceLabel: TrimmedNonEmptyString,
  updatedAt: Schema.String,
  tabs: Schema.Array(ExternalBrowserSyncedTab),
});
export type ExternalBrowserSyncedThread = typeof ExternalBrowserSyncedThread.Type;

export const ExternalBrowserOriginApproval = Schema.Struct({
  approvalId: TrimmedNonEmptyString,
  clientId: PreviewAutomationClientId,
  threadId: ThreadId,
  tabId: PreviewTabId,
  origin: TrimmedNonEmptyString,
  url: Schema.String,
  requestedAt: Schema.String,
});
export type ExternalBrowserOriginApproval = typeof ExternalBrowserOriginApproval.Type;

export const ExternalBrowserHostSummary = Schema.Struct({
  clientId: PreviewAutomationClientId,
  connectionId: PreviewAutomationConnectionId,
  sessionId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  browserName: TrimmedNonEmptyString,
  os: TrimmedNonEmptyString,
  loopbackShared: Schema.Boolean,
  incognito: Schema.Boolean,
  paused: Schema.Boolean,
  connectedAt: Schema.String,
  supportedOperations: Schema.Array(PreviewAutomationOperation),
  tabs: Schema.Array(ExternalBrowserTabSummary),
  pendingApprovals: Schema.Array(ExternalBrowserOriginApproval),
});
export type ExternalBrowserHostSummary = typeof ExternalBrowserHostSummary.Type;

export const ExternalBrowserThreadBinding = Schema.Struct({
  threadId: ThreadId,
  clientId: PreviewAutomationClientId,
});
export type ExternalBrowserThreadBinding = typeof ExternalBrowserThreadBinding.Type;

export const ExternalBrowserStateSnapshot = Schema.Struct({
  hosts: Schema.Array(ExternalBrowserHostSummary),
  threadBindings: Schema.Array(ExternalBrowserThreadBinding),
  syncedThreads: Schema.optional(Schema.Array(ExternalBrowserSyncedThread)),
});
export type ExternalBrowserStateSnapshot = typeof ExternalBrowserStateSnapshot.Type;

export const ExternalBrowserPointerEvent = Schema.Struct({
  clientId: PreviewAutomationClientId,
  threadId: ThreadId,
  tabId: PreviewTabId,
  phase: Schema.Literals(["move", "click"]),
  x: Schema.Number,
  y: Schema.Number,
  viewportWidth: Schema.Number,
  viewportHeight: Schema.Number,
  targetLabel: Schema.optional(Schema.String),
  sequence: NonNegativeInt,
});
export type ExternalBrowserPointerEvent = typeof ExternalBrowserPointerEvent.Type;

export const ExternalBrowserFrameEvent = Schema.Struct({
  clientId: PreviewAutomationClientId,
  threadId: ThreadId,
  tabId: PreviewTabId,
  mimeType: Schema.Literal("image/jpeg"),
  dataBase64: Schema.String,
  width: NonNegativeInt,
  height: NonNegativeInt,
  viewportWidth: Schema.Number,
  viewportHeight: Schema.Number,
  capturedAt: Schema.String,
  stale: Schema.optional(Schema.Boolean),
});
export type ExternalBrowserFrameEvent = typeof ExternalBrowserFrameEvent.Type;

export const ExternalBrowserAnnotationEvent = Schema.Struct({
  clientId: PreviewAutomationClientId,
  hostLabel: TrimmedNonEmptyString,
  threadId: Schema.NullOr(ThreadId),
  tabId: Schema.NullOr(PreviewTabId),
  annotation: PreviewAnnotationPayloadSchema,
  submission: PreviewAnnotationSubmissionSchema,
});
export type ExternalBrowserAnnotationEvent = typeof ExternalBrowserAnnotationEvent.Type;

export const ExternalBrowserHandoverEvent = Schema.Struct({
  handoverId: TrimmedNonEmptyString,
  clientId: PreviewAutomationClientId,
  browserName: TrimmedNonEmptyString,
  tabId: PreviewTabId,
  url: Schema.String,
  title: Schema.optional(Schema.String),
  handedOverAt: Schema.String,
});
export type ExternalBrowserHandoverEvent = typeof ExternalBrowserHandoverEvent.Type;

export const ExternalBrowserEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: ExternalBrowserStateSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("pointer"),
    event: ExternalBrowserPointerEvent,
  }),
  Schema.Struct({
    type: Schema.Literal("frame"),
    event: ExternalBrowserFrameEvent,
  }),
  Schema.Struct({
    type: Schema.Literal("annotation"),
    event: ExternalBrowserAnnotationEvent,
  }),
  Schema.Struct({
    type: Schema.Literal("handover"),
    event: ExternalBrowserHandoverEvent,
  }),
]);
export type ExternalBrowserEvent = typeof ExternalBrowserEvent.Type;

export const ExternalBrowserBindThreadInput = Schema.Struct({
  threadId: ThreadId,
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

export const ExternalBrowserControlInput = Schema.Struct({
  clientId: PreviewAutomationClientId,
  threadId: Schema.optional(ThreadId),
  tabId: Schema.optional(PreviewTabId),
  action: ExternalBrowserControlAction,
});
export type ExternalBrowserControlInput = typeof ExternalBrowserControlInput.Type;

export const ExternalBrowserSetScreencastInput = Schema.Struct({
  clientId: PreviewAutomationClientId,
  threadId: ThreadId,
  tabId: PreviewTabId,
  enabled: Schema.Boolean,
});
export type ExternalBrowserSetScreencastInput = typeof ExternalBrowserSetScreencastInput.Type;

export const ExternalBrowserTarget = Schema.Literals(["chromium", "firefox", "safari"]);
export type ExternalBrowserTarget = typeof ExternalBrowserTarget.Type;

export const ExternalBrowserInstallInput = Schema.Struct({
  target: ExternalBrowserTarget,
});
export type ExternalBrowserInstallInput = typeof ExternalBrowserInstallInput.Type;

export const ExternalBrowserInstallResult = Schema.Struct({
  target: ExternalBrowserTarget,
  installDir: TrimmedNonEmptyString,
  appPath: Schema.optional(TrimmedNonEmptyString),
  nextStep: Schema.String,
});
export type ExternalBrowserInstallResult = typeof ExternalBrowserInstallResult.Type;

export class ExternalBrowserError extends Schema.TaggedError<ExternalBrowserError>()(
  "ExternalBrowserError",
  {
    message: Schema.String,
  },
) {}

export const ExternalBrowserWsHelloMessage = Schema.Struct({
  type: Schema.Literal("hello"),
  protocolVersion: Schema.Int,
  clientId: PreviewAutomationClientId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  browserName: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  os: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
  loopbackShared: Schema.optional(Schema.Boolean),
  incognito: Schema.optional(Schema.Boolean),
  supportedOperations: Schema.Array(PreviewAutomationOperation),
});
export type ExternalBrowserWsHelloMessage = typeof ExternalBrowserWsHelloMessage.Type;

export const ExternalBrowserWsStateMessage = Schema.Struct({
  type: Schema.Literal("state"),
  paused: Schema.Boolean,
  incognito: Schema.optional(Schema.Boolean),
  tabs: Schema.Array(ExternalBrowserTabSummary),
  pendingApprovals: Schema.Array(
    Schema.Struct({
      approvalId: TrimmedNonEmptyString,
      threadId: ThreadId,
      tabId: PreviewTabId,
      origin: TrimmedNonEmptyString,
      url: Schema.String,
      requestedAt: Schema.String,
    }),
  ),
});
export type ExternalBrowserWsStateMessage = typeof ExternalBrowserWsStateMessage.Type;

export const ExternalBrowserWsResponseMessage = Schema.Struct({
  type: Schema.Literal("response"),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  url: Schema.optional(Schema.String),
  error: Schema.optional(
    Schema.Struct({
      _tag: TrimmedNonEmptyString,
      message: Schema.String,
      detail: Schema.optional(Schema.Unknown),
    }),
  ),
});
export type ExternalBrowserWsResponseMessage = typeof ExternalBrowserWsResponseMessage.Type;

export const ExternalBrowserWsPointerMessage = Schema.Struct({
  type: Schema.Literal("pointer"),
  threadId: ThreadId,
  tabId: PreviewTabId,
  phase: Schema.Literals(["move", "click"]),
  x: Schema.Number,
  y: Schema.Number,
  viewportWidth: Schema.Number,
  viewportHeight: Schema.Number,
  targetLabel: Schema.optional(Schema.String),
});
export type ExternalBrowserWsPointerMessage = typeof ExternalBrowserWsPointerMessage.Type;

export const ExternalBrowserWsFrameMessage = Schema.Struct({
  type: Schema.Literal("frame"),
  threadId: ThreadId,
  tabId: PreviewTabId,
  dataBase64: Schema.String,
  width: NonNegativeInt,
  height: NonNegativeInt,
  viewportWidth: Schema.Number,
  viewportHeight: Schema.Number,
  stale: Schema.optional(Schema.Boolean),
});
export type ExternalBrowserWsFrameMessage = typeof ExternalBrowserWsFrameMessage.Type;

export const ExternalBrowserWsAnnotationMessage = Schema.Struct({
  type: Schema.Literal("annotation"),
  threadId: Schema.NullOr(ThreadId),
  tabId: Schema.NullOr(PreviewTabId),
  annotation: PreviewAnnotationPayloadSchema,
  submission: PreviewAnnotationSubmissionSchema,
});
export type ExternalBrowserWsAnnotationMessage = typeof ExternalBrowserWsAnnotationMessage.Type;

export const ExternalBrowserWsHandoverMessage = Schema.Struct({
  type: Schema.Literal("handover"),
  tabId: PreviewTabId,
  url: Schema.String,
  title: Schema.optional(Schema.String),
});
export type ExternalBrowserWsHandoverMessage = typeof ExternalBrowserWsHandoverMessage.Type;

export const ExternalBrowserWsClientMessage = Schema.Union([
  ExternalBrowserWsHelloMessage,
  Schema.Struct({ type: Schema.Literal("ping") }),
  Schema.Struct({ type: Schema.Literal("pong") }),
  ExternalBrowserWsStateMessage,
  ExternalBrowserWsResponseMessage,
  ExternalBrowserWsPointerMessage,
  ExternalBrowserWsFrameMessage,
  ExternalBrowserWsAnnotationMessage,
  ExternalBrowserWsHandoverMessage,
]);
export type ExternalBrowserWsClientMessage = typeof ExternalBrowserWsClientMessage.Type;

export const ExternalBrowserWsServerMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("welcome"),
    protocolVersion: Schema.Int,
    connectionId: PreviewAutomationConnectionId,
    environmentId: EnvironmentId,
    sessionId: TrimmedNonEmptyString,
  }),
  Schema.Struct({ type: Schema.Literal("ping") }),
  Schema.Struct({ type: Schema.Literal("pong") }),
  Schema.Struct({
    type: Schema.Literal("request"),
    request: PreviewAutomationRequest,
    threadTitle: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("control"),
    action: ExternalBrowserControlAction,
    threadId: Schema.optional(ThreadId),
    tabId: Schema.optional(PreviewTabId),
  }),
  Schema.Struct({
    type: Schema.Literal("originDecision"),
    approvalId: TrimmedNonEmptyString,
    decision: ExternalBrowserOriginDecision,
  }),
  Schema.Struct({
    type: Schema.Literal("screencast"),
    threadId: ThreadId,
    tabId: PreviewTabId,
    enabled: Schema.Boolean,
    leaseMs: Schema.optional(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal("turnEnded"),
    threadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("syncState"),
    threads: Schema.Array(ExternalBrowserSyncedThread),
    updatedAt: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("syncRestore"),
    threadId: ThreadId,
    tabs: Schema.Array(ExternalBrowserSyncedTab),
  }),
]);
export type ExternalBrowserWsServerMessage = typeof ExternalBrowserWsServerMessage.Type;
