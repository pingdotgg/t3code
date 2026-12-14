import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { NonBlankString, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BrowserProfileId } from "./browserProfile.ts";

const BROWSER_IMPORT_SOURCE_IDS = [
  "chrome",
  "chromium",
  "edge",
  "brave",
  "vivaldi",
  "opera",
  "arc",
  "helium",
  "firefox",
  "zen",
  "safari",
] as const;

export const BrowserImportSourceId = Schema.Literals(BROWSER_IMPORT_SOURCE_IDS);
export type BrowserImportSourceId = typeof BrowserImportSourceId.Type;

export const BrowserImportUnavailableReason = Schema.Literals([
  "notInstalled",
  "needsKeychainApproval",
  "keychainItemMissing",
  "needsFullDiskAccess",
  "browserRunning",
  "unsupportedPlatform",
]);
export type BrowserImportUnavailableReason = typeof BrowserImportUnavailableReason.Type;

export const BrowserImportFailureReason = Schema.Literals([
  ...BrowserImportUnavailableReason.literals,
  "keychainUnavailable",
  "unknownSource",
  "unknownSourceProfile",
  "sessionUnavailable",
  "profileNotSaved",
  "profileLimitReached",
  "readFailed",
]);
export type BrowserImportFailureReason = typeof BrowserImportFailureReason.Type;

export const BrowserImportSourceContainer = Schema.Struct({
  userContextId: Schema.Int,
  name: TrimmedNonEmptyString,
  color: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
});
export type BrowserImportSourceContainer = typeof BrowserImportSourceContainer.Type;

export const BrowserImportSourceProfile = Schema.Struct({
  directory: NonBlankString,
  name: TrimmedNonEmptyString,
  cookieCount: Schema.optional(Schema.Int),
  /** Firefox/Zen containers; the default container is `userContextId` 0. */
  containers: Schema.optional(Schema.Array(BrowserImportSourceContainer)),
});
export type BrowserImportSourceProfile = typeof BrowserImportSourceProfile.Type;

export const BrowserImportSource = Schema.Struct({
  id: BrowserImportSourceId,
  name: TrimmedNonEmptyString,
  profiles: Schema.Array(BrowserImportSourceProfile),
  unavailable: Schema.optional(BrowserImportUnavailableReason),
});
export type BrowserImportSource = typeof BrowserImportSource.Type;

export const BrowserImportInput = Schema.Struct({
  sourceId: BrowserImportSourceId,
  sourceProfileDirectory: NonBlankString,
  targetProfileId: BrowserProfileId,
  /** Firefox/Zen container. Omitted or 0 imports the default container (`originAttributes = ''`). */
  sourceContainerId: Schema.optional(Schema.Int),
});
export type BrowserImportInput = typeof BrowserImportInput.Type;

export const DesktopPreviewImportCookiesInputSchema = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  sourceId: BrowserImportSourceId,
  sourceProfileDirectory: NonBlankString,
  targetProfileId: BrowserProfileId,
  sourceContainerId: Schema.optional(Schema.Int),
});

export const BrowserImportResult = Schema.Struct({
  imported: Schema.Int,
  skipped: Schema.Int,
  skippedDomains: Schema.Array(Schema.String),
});
export type BrowserImportResult = typeof BrowserImportResult.Type;

const BROWSER_IMPORT_UNAVAILABLE_COPY: Readonly<Record<BrowserImportUnavailableReason, string>> = {
  notInstalled: "Not installed on this machine.",
  needsKeychainApproval: "Needs Keychain access to read its cookies.",
  keychainItemMissing:
    "No encryption key in your Keychain. Sign in to that browser once, then retry.",
  needsFullDiskAccess:
    "Give T3 Code Full Disk Access in System Settings → Privacy & Security, then retry.",
  browserRunning: "Quit the browser first so its cookie database can be read.",
  unsupportedPlatform: "Importing from this browser isn't possible on this platform.",
};

/** One Zen/Firefox profile+container mapped onto a T3 built-in browser profile. */
export const ZenCookieAutoSyncMapping = Schema.Struct({
  sourceId: Schema.Literals(["zen", "firefox"]),
  sourceProfileDirectory: NonBlankString,
  sourceContainerId: Schema.Int,
  targetProfileId: BrowserProfileId,
});
export type ZenCookieAutoSyncMapping = typeof ZenCookieAutoSyncMapping.Type;

// Defaulted fields keep sparse wire encoding safe: the server strips default sub-fields
// (e.g. `mappings: []`) from the payload, so decoding must restore them.
export const ZenCookieAutoSyncSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  mappings: Schema.Array(ZenCookieAutoSyncMapping).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type ZenCookieAutoSyncSettings = typeof ZenCookieAutoSyncSettings.Type;

/** Off by default: nothing watches or reads Zen until the user turns this on. */
export const DEFAULT_ZEN_COOKIE_AUTO_SYNC: ZenCookieAutoSyncSettings = {
  enabled: false,
  mappings: [],
};

export const ZenCookieAutoSyncConfigureInput = Schema.Struct({
  environmentId: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  mappings: Schema.Array(ZenCookieAutoSyncMapping),
});
export type ZenCookieAutoSyncConfigureInput = typeof ZenCookieAutoSyncConfigureInput.Type;

export const ZenCookieAutoSyncStatus = Schema.Struct({
  enabled: Schema.Boolean,
  syncing: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastImported: Schema.Int,
  totalSynced: Schema.Int,
  lastError: Schema.NullOr(Schema.String),
});
export type ZenCookieAutoSyncStatus = typeof ZenCookieAutoSyncStatus.Type;

export const ZenCookieAutoSyncNowResult = Schema.Struct({
  imported: Schema.Int,
  totalSynced: Schema.Int,
  skipped: Schema.Int,
  syncedAt: Schema.String,
});
export type ZenCookieAutoSyncNowResult = typeof ZenCookieAutoSyncNowResult.Type;

export const BROWSER_IMPORT_FAILURE_COPY: Readonly<Record<BrowserImportFailureReason, string>> = {
  ...BROWSER_IMPORT_UNAVAILABLE_COPY,
  keychainUnavailable:
    "The system keyring could not be accessed. Make sure your desktop keyring is running and unlocked, then retry.",
  unknownSource: "That browser is no longer available to import from.",
  unknownSourceProfile: "That browser profile no longer exists.",
  sessionUnavailable: "The target profile could not be opened.",
  profileNotSaved: "The cookies were imported, but the new profile couldn't be saved. Try again.",
  profileLimitReached:
    "You've reached the profile limit. Delete a profile or import into an existing one.",
  readFailed: "The browser's cookie database could not be read.",
};
