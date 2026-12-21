import * as Schema from "effect/Schema";

/**
 * The Hub Work builds update from a private, authenticated channel instead of GitHub. The desktop
 * app asks its own server for a short-lived feed token; the server gets it from TruSphere through
 * the account binding. See docs/operations/06_trucode-fork.md (Work updates).
 */
export const WORK_UPDATE_TOKEN_ROUTE = "/api/trucode/work-updates/token";

/** The add-on asks on every platform; desktop Work builds (and their feed) are mac and Linux only. */
export const WorkUpdatePlatform = Schema.Literals(["mac", "linux", "windows"]);
export type WorkUpdatePlatform = typeof WorkUpdatePlatform.Type;

export const WorkUpdateArch = Schema.Literals(["arm64", "x64"]);
export type WorkUpdateArch = typeof WorkUpdateArch.Type;

export const WorkUpdateTokenRequest = Schema.Struct({
  platform: WorkUpdatePlatform,
  arch: WorkUpdateArch,
  currentVersion: Schema.String,
});
export type WorkUpdateTokenRequest = typeof WorkUpdateTokenRequest.Type;

/**
 * Why a Work build cannot check its channel right now; clients show their own copy for each.
 * `not-published` (the channel has no build yet) comes only from the feed, never the token route.
 */
export const WorkUpdateFeedProblem = Schema.Literals([
  "not-connected",
  "disabled",
  "not-published",
  "error",
]);
export type WorkUpdateFeedProblem = typeof WorkUpdateFeedProblem.Type;

export const WorkUpdateTokenResult = Schema.Union([
  Schema.TaggedStruct("Granted", {
    /** Absolute URL of the channel directory, ending in a slash. */
    feedUrl: Schema.String,
    token: Schema.String,
    expiresIn: Schema.Number,
  }),
  Schema.TaggedStruct("Refused", {
    problem: WorkUpdateFeedProblem,
    /** A short reason safe to show and log; never a token. */
    detail: Schema.String,
  }),
]);
export type WorkUpdateTokenResult = typeof WorkUpdateTokenResult.Type;
