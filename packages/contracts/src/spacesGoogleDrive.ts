import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { SpaceBlockId, SpaceId, SpacePageId, StableId } from "./spacesCore.ts";

export const SPACE_DRIVE_LIMITS = {
  maxAccounts: 10,
  maxImportFiles: 100,
  /** Files one sign-in can return; those past `maxImportFiles` are reported as skipped. */
  maxPickedFiles: 500,
  maxConflicts: 100,
  maxLocalOnlyBlockIds: 500,
  maxNameChars: 500,
  maxIdChars: 256,
  maxUrlChars: 2048,
  maxAuthorizationUrlChars: 4096,
  maxCallbackUrlChars: 16_384,
  maxClientIdChars: 512,
  maxClientSecretChars: 512,
  maxConflictTextChars: 20_000,
} as const;

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const driveId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SPACE_DRIVE_LIMITS.maxIdChars),
);

export const SpaceDriveAccountId = driveId.pipe(Schema.brand("SpaceDriveAccountId"));
export type SpaceDriveAccountId = typeof SpaceDriveAccountId.Type;
export const SpaceDriveFileId = driveId.pipe(Schema.brand("SpaceDriveFileId"));
export type SpaceDriveFileId = typeof SpaceDriveFileId.Type;
export const SpaceDriveAttemptId = driveId.pipe(Schema.brand("SpaceDriveAttemptId"));
export type SpaceDriveAttemptId = typeof SpaceDriveAttemptId.Type;
export const SpaceDriveConflictId = driveId.pipe(Schema.brand("SpaceDriveConflictId"));
export type SpaceDriveConflictId = typeof SpaceDriveConflictId.Type;

export const SpaceDriveStatusInput = Schema.Struct({ environmentId: EnvironmentId });
export type SpaceDriveStatusInput = typeof SpaceDriveStatusInput.Type;

export const SpaceDriveAccount = Schema.Struct({
  accountId: SpaceDriveAccountId,
  /** How Google names the account, for display. */
  label: text(SPACE_DRIVE_LIMITS.maxNameChars),
  needsReconnect: Schema.Boolean,
  linkCount: NonNegativeInt,
});
export type SpaceDriveAccount = typeof SpaceDriveAccount.Type;

/** Never carries the client id, client secret or a token. */
export const SpaceDriveStatus = Schema.Struct({
  enabled: Schema.Boolean,
  appConfigured: Schema.Boolean,
  accounts: Schema.Array(SpaceDriveAccount).check(
    Schema.isMaxLength(SPACE_DRIVE_LIMITS.maxAccounts),
  ),
});
export type SpaceDriveStatus = typeof SpaceDriveStatus.Type;

export const SpaceDriveConfigureAppInput = Schema.Struct({
  environmentId: EnvironmentId,
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(SPACE_DRIVE_LIMITS.maxClientIdChars)),
  clientSecret: TrimmedNonEmptyString.check(
    Schema.isMaxLength(SPACE_DRIVE_LIMITS.maxClientSecretChars),
  ),
});
export type SpaceDriveConfigureAppInput = typeof SpaceDriveConfigureAppInput.Type;

export const SpaceDriveDisconnectAccountInput = Schema.Struct({
  environmentId: EnvironmentId,
  accountId: SpaceDriveAccountId,
});
export type SpaceDriveDisconnectAccountInput = typeof SpaceDriveDisconnectAccountInput.Type;

export const SpaceDriveImportStartInput = Schema.Struct({
  environmentId: EnvironmentId,
  spaceId: SpaceId,
  /** Applies to Google Docs; other files are always one-time copies. */
  keepInSync: Schema.Boolean,
  /** Sign an account in again without picking files. */
  reconnectAccountId: Schema.optionalKey(SpaceDriveAccountId),
});
export type SpaceDriveImportStartInput = typeof SpaceDriveImportStartInput.Type;

export const SpaceDriveImportOutcome = Schema.Literals(["imported", "copied", "skipped", "failed"]);
export type SpaceDriveImportOutcome = typeof SpaceDriveImportOutcome.Type;
export const SpaceDriveImportReason = Schema.Literals([
  "unsupported_type",
  "too_large",
  "already_linked",
  "trashed",
  "access_denied",
  "api_disabled",
  "limit_exceeded",
  "rate_limited",
  "download_failed",
  "conversion_failed",
  "write_failed",
]);
export type SpaceDriveImportReason = typeof SpaceDriveImportReason.Type;

export const SpaceDriveImportFileResult = Schema.Struct({
  fileId: SpaceDriveFileId,
  name: text(SPACE_DRIVE_LIMITS.maxNameChars),
  outcome: SpaceDriveImportOutcome,
  /** The new page, or the existing one for `already_linked`. */
  pageId: Schema.optionalKey(SpacePageId),
  linked: Schema.Boolean,
  reason: Schema.optionalKey(SpaceDriveImportReason),
  /** Images of an imported Doc that could not be copied to the page. */
  omittedImages: Schema.optionalKey(NonNegativeInt),
});
export type SpaceDriveImportFileResult = typeof SpaceDriveImportFileResult.Type;

export const SpaceDriveImportEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("authorization"),
    attemptId: SpaceDriveAttemptId,
    authorizationUrl: text(SPACE_DRIVE_LIMITS.maxAuthorizationUrlChars),
    expiresAt: IsoDateTime,
  }),
  /** Sent before each file is worked on; `index` counts from 0. */
  Schema.Struct({
    type: Schema.Literal("progress"),
    index: NonNegativeInt,
    total: NonNegativeInt,
    name: text(SPACE_DRIVE_LIMITS.maxNameChars),
  }),
  Schema.Struct({
    type: Schema.Literal("completed"),
    accountId: SpaceDriveAccountId,
    results: Schema.Array(SpaceDriveImportFileResult).check(
      Schema.isMaxLength(SPACE_DRIVE_LIMITS.maxPickedFiles),
    ),
  }),
]);
export type SpaceDriveImportEvent = typeof SpaceDriveImportEvent.Type;

/** The address the browser landed on, for when the loopback listener is out of reach. */
export const SpaceDriveSubmitCallbackInput = Schema.Struct({
  environmentId: EnvironmentId,
  attemptId: SpaceDriveAttemptId,
  callbackUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(SPACE_DRIVE_LIMITS.maxCallbackUrlChars),
  ),
});
export type SpaceDriveSubmitCallbackInput = typeof SpaceDriveSubmitCallbackInput.Type;

export const SpaceDriveLinkInput = Schema.Struct({
  environmentId: EnvironmentId,
  pageId: SpacePageId,
});
export type SpaceDriveLinkInput = typeof SpaceDriveLinkInput.Type;

export const SpaceDriveLinkState = Schema.Literals([
  "synced",
  "syncing",
  "conflict",
  "paused",
  "reconnect",
]);
export type SpaceDriveLinkState = typeof SpaceDriveLinkState.Type;
export const SpaceDrivePauseReason = Schema.Literals([
  "user",
  "doc_trashed",
  "access_lost",
  "view_only",
  "page_trashed",
  "account_disconnected",
  "mass_deletion",
  "sync_failed",
]);
export type SpaceDrivePauseReason = typeof SpaceDrivePauseReason.Type;

/** What the mass-deletion guard stopped: `deleted` of `total` synced blocks would go from `side`. */
export const SpaceDriveDeletionGuard = Schema.Struct({
  side: Schema.Literals(["spaces", "google"]),
  deleted: NonNegativeInt,
  total: NonNegativeInt,
});
export type SpaceDriveDeletionGuard = typeof SpaceDriveDeletionGuard.Type;

export const SpaceDriveLink = Schema.Struct({
  pageId: SpacePageId,
  accountId: SpaceDriveAccountId,
  fileId: SpaceDriveFileId,
  /** "Open in Drive". */
  webViewUrl: text(SPACE_DRIVE_LIMITS.maxUrlChars),
  state: SpaceDriveLinkState,
  pauseReason: Schema.optionalKey(SpaceDrivePauseReason),
  guard: Schema.optionalKey(SpaceDriveDeletionGuard),
  conflictCount: NonNegativeInt,
  lastSyncedAt: Schema.NullOr(IsoDateTime),
  /** Blocks that stay on the page and are not synced with the Google Doc. */
  localOnlyBlockIds: Schema.Array(SpaceBlockId).check(
    Schema.isMaxLength(SPACE_DRIVE_LIMITS.maxLocalOnlyBlockIds),
  ),
});
export type SpaceDriveLink = typeof SpaceDriveLink.Type;

export const SpaceDriveLinkResult = Schema.Struct({
  pageId: SpacePageId,
  link: Schema.NullOr(SpaceDriveLink),
});
export type SpaceDriveLinkResult = typeof SpaceDriveLinkResult.Type;

export const SpaceDriveResumeInput = Schema.Struct({
  ...SpaceDriveLinkInput.fields,
  /** Lets the next cycle apply the deletions the guard stopped. */
  confirmDeletions: Schema.optionalKey(Schema.Boolean),
});
export type SpaceDriveResumeInput = typeof SpaceDriveResumeInput.Type;

export const SpaceDriveConflictVersion = Schema.Struct({
  text: text(SPACE_DRIVE_LIMITS.maxConflictTextChars),
});
export type SpaceDriveConflictVersion = typeof SpaceDriveConflictVersion.Type;

export const SpaceDriveConflict = Schema.Struct({
  /** Changes whenever either version does, so a stale choice is refused. */
  conflictId: SpaceDriveConflictId,
  blockId: SpaceBlockId,
  /** Null when that side deleted the block. */
  spaces: Schema.NullOr(SpaceDriveConflictVersion),
  google: Schema.NullOr(SpaceDriveConflictVersion),
  /** False when the Doc's side cannot be written, so keeping Spaces would only conflict again. */
  canKeepSpaces: Schema.Boolean,
});
export type SpaceDriveConflict = typeof SpaceDriveConflict.Type;

export const SpaceDriveConflictsResult = Schema.Struct({
  pageId: SpacePageId,
  conflicts: Schema.Array(SpaceDriveConflict).check(
    Schema.isMaxLength(SPACE_DRIVE_LIMITS.maxConflicts),
  ),
});
export type SpaceDriveConflictsResult = typeof SpaceDriveConflictsResult.Type;

export const SpaceDriveResolveConflictInput = Schema.Struct({
  ...SpaceDriveLinkInput.fields,
  conflictId: SpaceDriveConflictId,
  keep: Schema.Literals(["spaces", "google"]),
});
export type SpaceDriveResolveConflictInput = typeof SpaceDriveResolveConflictInput.Type;

const DRIVE_ERROR_MESSAGES = {
  disabled: "Google Drive is turned off.",
  not_configured: "Add your Google app before using Google Drive.",
  invalid_app: "Google did not accept the app's client ID and secret.",
  attempt_not_found: "That sign-in is no longer open. Start again.",
  attempt_expired: "The sign-in took too long. Start again.",
  invalid_callback: "That address is not the one Google sent you to.",
  authorization_denied: "Google sign-in was cancelled.",
  authorization_failed: "Google sign-in failed.",
  wrong_account: "Sign in with the same Google account you connected before.",
  api_disabled: "Turn on the Google Drive API and Google Docs API for your Google app.",
  reconnect_required: "Reconnect your Google account.",
  account_not_found: "That Google account is not connected.",
  account_limit: "Too many Google accounts are connected.",
  link_not_found: "This page is not connected to a Google Doc.",
  conflict_not_found: "That conflict changed or was already resolved.",
  rate_limited: "Google is limiting requests. Try again later.",
  unavailable: "Google Drive could not be reached.",
  storage: "Google Drive data could not be saved.",
} as const;

/** Holds a reason only: causes can carry URLs with codes, tokens or secrets. */
export class SpaceDriveError extends Schema.TaggedError<SpaceDriveError>()("SpaceDriveError", {
  reason: Schema.Literals([
    "disabled",
    "not_configured",
    "invalid_app",
    "attempt_not_found",
    "attempt_expired",
    "invalid_callback",
    "authorization_denied",
    "authorization_failed",
    "wrong_account",
    "api_disabled",
    "reconnect_required",
    "account_not_found",
    "account_limit",
    "link_not_found",
    "conflict_not_found",
    "rate_limited",
    "unavailable",
    "storage",
  ]),
  id: Schema.optionalKey(StableId),
}) {
  override get message(): string {
    return DRIVE_ERROR_MESSAGES[this.reason];
  }
}
