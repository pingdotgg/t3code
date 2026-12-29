import * as Schema from "effect/Schema";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION = 1 as const;

export const DesktopAppActivationPlatform = Schema.Literals(["darwin", "linux", "win32"]);
export type DesktopAppActivationPlatform = typeof DesktopAppActivationPlatform.Type;

export const DesktopAppActivationRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("open-workspace"),
  workspaceRoot: TrimmedNonEmptyString,
  platform: DesktopAppActivationPlatform,
});
export type DesktopAppActivationRequest = typeof DesktopAppActivationRequest.Type;

const DesktopFrontendSource = Schema.Union([
  Schema.Struct({ server: TrimmedNonEmptyString }),
  Schema.Struct({ directory: TrimmedNonEmptyString }),
]);
export type DesktopFrontendSource = typeof DesktopFrontendSource.Type;

export const DesktopFrontendRequest = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  type: Schema.Literal("frontend"),
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("use"), source: DesktopFrontendSource }),
    Schema.Struct({ type: Schema.Literals(["status", "restore"]) }),
  ]),
});
export type DesktopFrontendRequest = typeof DesktopFrontendRequest.Type;

/** What the desktop app's local control socket accepts. Only activation requests reach the renderer. */
export const DesktopAppControlRequest = Schema.Union([
  DesktopAppActivationRequest,
  DesktopFrontendRequest,
]);
export type DesktopAppControlRequest = typeof DesktopAppControlRequest.Type;

export const DesktopAppActivationErrorCode = Schema.Literals([
  "invalid-request",
  "renderer-unavailable",
  "environment-unavailable",
  "platform-mismatch",
  "project-create-failed",
  "thread-open-failed",
  "frontend-unavailable",
  "frontend-declined",
  "request-timeout",
  "internal-error",
]);
export type DesktopAppActivationErrorCode = typeof DesktopAppActivationErrorCode.Type;

export const DesktopAppActivationSuccess = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(true),
  projectId: ProjectId,
  threadId: ThreadId,
});
export type DesktopAppActivationSuccess = typeof DesktopAppActivationSuccess.Type;

export const DesktopAppActivationFailure = Schema.Struct({
  version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
  requestId: TrimmedNonEmptyString,
  ok: Schema.Literal(false),
  code: DesktopAppActivationErrorCode,
  message: TrimmedNonEmptyString,
});
export type DesktopAppActivationFailure = typeof DesktopAppActivationFailure.Type;

export const DesktopAppActivationResponse = Schema.Union([
  DesktopAppActivationSuccess,
  DesktopAppActivationFailure,
]);
export type DesktopAppActivationResponse = typeof DesktopAppActivationResponse.Type;

export const DesktopFrontendResponse = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(DESKTOP_APP_ACTIVATION_PROTOCOL_VERSION),
    requestId: TrimmedNonEmptyString,
    ok: Schema.Literal(true),
    saved: Schema.NullOr(DesktopFrontendSource),
    /** False with a saved source means it could not be opened, so the bundled frontend is showing. */
    active: Schema.Boolean,
  }),
  DesktopAppActivationFailure,
]);
export type DesktopFrontendResponse = typeof DesktopFrontendResponse.Type;
