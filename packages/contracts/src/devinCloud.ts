import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SrpDiffPreflight, SrpProjectState } from "./srp.ts";

/**
 * Devin Cloud under SRP (fork addition; SRP by Marcus Frossard Teixeira):
 * executor, never authority. The key lives in settings, never here.
 */
export const DevinCloudApiVersion = Schema.Literals(["v3", "v1"]);
export type DevinCloudApiVersion = typeof DevinCloudApiVersion.Type;

export const DevinCloudPullRequest = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
});
export type DevinCloudPullRequest = typeof DevinCloudPullRequest.Type;

export const DevinCloudSession = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  url: Schema.optionalKey(Schema.String),
  /** Raw Devin status (`new`, `running`, `suspended`, `exit`, …); "unknown" when omitted. */
  status: Schema.String,
  statusDetail: Schema.optionalKey(Schema.String),
  acusConsumed: Schema.optionalKey(Schema.Number),
  title: Schema.optionalKey(Schema.String),
  isArchived: Schema.optionalKey(Schema.Boolean),
  pullRequests: Schema.Array(DevinCloudPullRequest),
  /** Validated structured output when the session produced one (get/list). */
  structuredOutput: Schema.optionalKey(Schema.Unknown),
  apiVersion: DevinCloudApiVersion,
});
export type DevinCloudSession = typeof DevinCloudSession.Type;

/**
 * Gate verdict: "blocked" refuses acceptance even with approval. A PR
 * link alone is a claim, so no diff/paths means blocked.
 */
export const DevinCloudGateVerdict = Schema.Struct({
  decision: Schema.Literals(["blocked", "awaiting-human-approval"]),
  sessionId: TrimmedNonEmptyString,
  changedPaths: Schema.Array(Schema.String),
  pullRequestUrls: Schema.Array(Schema.String),
  /** Why it blocked, or what approval would accept. Evidence, not a claim. */
  reasons: Schema.Array(Schema.String),
  preflight: Schema.optionalKey(SrpDiffPreflight),
});
export type DevinCloudGateVerdict = typeof DevinCloudGateVerdict.Type;

export class DevinCloudRequestError extends Schema.TaggedError<DevinCloudRequestError>()(
  "DevinCloudRequestError",
  {
    message: Schema.String,
  },
) {}

export const DevinCloudListSessionsInput = Schema.Struct({
  first: Schema.optionalKey(PositiveInt),
});
export type DevinCloudListSessionsInput = typeof DevinCloudListSessionsInput.Type;

/**
 * Listing without a configured key is a state, not an error:
 * `configured: false` with no sessions, so the UI can show setup.
 */
export const DevinCloudListSessionsResult = Schema.Struct({
  sessions: Schema.Array(DevinCloudSession),
  configured: Schema.Boolean,
  apiVersion: Schema.optionalKey(DevinCloudApiVersion),
});
export type DevinCloudListSessionsResult = typeof DevinCloudListSessionsResult.Type;

export const DevinCloudCreateSessionInput = Schema.Struct({
  prompt: TrimmedNonEmptyString,
  /** Local repository root; its declared `.srp/` context joins the prompt. */
  cwd: Schema.optionalKey(TrimmedNonEmptyString),
  title: Schema.optionalKey(TrimmedNonEmptyString),
  /** Repositories for the cloud session to work on (v3 `repos`, `owner/repo`). */
  repos: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  maxAcuLimit: Schema.optionalKey(Schema.Number),
});
export type DevinCloudCreateSessionInput = typeof DevinCloudCreateSessionInput.Type;

export const DevinCloudGetSessionInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
});
export type DevinCloudGetSessionInput = typeof DevinCloudGetSessionInput.Type;

export const DevinCloudSendMessageInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
});
export type DevinCloudSendMessageInput = typeof DevinCloudSendMessageInput.Type;

export const DevinCloudTerminateSessionInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  archive: Schema.optionalKey(Schema.Boolean),
});
export type DevinCloudTerminateSessionInput = typeof DevinCloudTerminateSessionInput.Type;

export const DevinCloudGateProposalInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  cwd: TrimmedNonEmptyString,
  /** Unified diff of the session's change, when the caller fetched it. */
  diff: Schema.optionalKey(Schema.String),
  /** Changed paths, when there is no diff (e.g. from structured output). */
  changedPaths: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type DevinCloudGateProposalInput = typeof DevinCloudGateProposalInput.Type;

export const DevinCloudAcceptProposalInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  cwd: TrimmedNonEmptyString,
  diff: Schema.optionalKey(Schema.String),
  changedPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Explicit human approval; without it nothing is accepted. */
  approved: Schema.Boolean,
});
export type DevinCloudAcceptProposalInput = typeof DevinCloudAcceptProposalInput.Type;

export const DevinCloudAcceptProposalResult = Schema.Struct({
  accepted: Schema.Literal(true),
  verdict: DevinCloudGateVerdict,
});
export type DevinCloudAcceptProposalResult = typeof DevinCloudAcceptProposalResult.Type;

export const DevinCloudImportWikiInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** DeepWiki repository name, `owner/repo`. */
  repoName: TrimmedNonEmptyString,
});
export type DevinCloudImportWikiInput = typeof DevinCloudImportWikiInput.Type;

/**
 * Generated wiki docs import directly with declared provenance;
 * reimporting replaces imported files, never manual knowledge.
 */
export const DevinCloudImportWikiResult = Schema.Struct({
  repoName: TrimmedNonEmptyString,
  /** ISO timestamp of the import, also recorded in each file's provenance. */
  importedAt: Schema.String,
  written: Schema.Array(Schema.String),
  /** Stale imported files removed because the wiki no longer has them. */
  removed: Schema.Array(Schema.String),
  state: SrpProjectState,
});
export type DevinCloudImportWikiResult = typeof DevinCloudImportWikiResult.Type;

export const DevinCloudWikiPageChange = Schema.Struct({
  added: Schema.Array(Schema.String),
  changed: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
});
export type DevinCloudWikiPageChange = typeof DevinCloudWikiPageChange.Type;

/**
 * Auto-update state for one repository's imported wiki. Polling, not a
 * webhook: the server re-checks on the declared interval, reimports
 * only changed pages, and keeps the last good version on failure
 * (`lastError` says why the last check did not apply).
 */
export const DevinCloudWikiImportStatus = Schema.Struct({
  repoName: Schema.optionalKey(TrimmedNonEmptyString),
  lastCheckedAt: Schema.optionalKey(Schema.String),
  lastImportedAt: Schema.optionalKey(Schema.String),
  autoUpdate: Schema.Struct({
    enabled: Schema.Boolean,
    intervalMinutes: PositiveInt,
  }),
  lastChange: Schema.NullOr(DevinCloudWikiPageChange),
  lastError: Schema.optionalKey(Schema.String),
});
export type DevinCloudWikiImportStatus = typeof DevinCloudWikiImportStatus.Type;

export const DevinCloudWikiImportStatusInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
});
export type DevinCloudWikiImportStatusInput = typeof DevinCloudWikiImportStatusInput.Type;

export const DevinCloudCheckWikiUpdateInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
});
export type DevinCloudCheckWikiUpdateInput = typeof DevinCloudCheckWikiUpdateInput.Type;

export const DevinCloudCheckWikiUpdateResult = Schema.Struct({
  ...DevinCloudWikiImportStatus.fields,
  changed: Schema.Boolean,
});
export type DevinCloudCheckWikiUpdateResult = typeof DevinCloudCheckWikiUpdateResult.Type;

/**
 * Third plane: system `ssh` to a host running its own Devin CLI.
 * No REH, no password field; `identityFile` is only a key path.
 * Patterns refuse a leading `-` and shell syntax in joined fields.
 */
export const DevinSshHostId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
);
export type DevinSshHostId = typeof DevinSshHostId.Type;

/** Hostname, IP, or an alias from the user's own ssh config. */
export const DevinSshHostName = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
);
export const DevinSshUserName = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9._][A-Za-z0-9._-]*$/),
);
/** One program name or path on the host; never a shell command line. */
export const DevinSshCommand = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[A-Za-z0-9._/~][A-Za-z0-9._/~-]*$/),
);
/** A path with no control characters; it is shell-quoted for the host. */
const DevinSshPath = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) => !/[\u0000-\u001f\u007f]/.test(value), {
    expected: "a path without control characters",
  }),
);

export const DevinSshHost = Schema.Struct({
  id: DevinSshHostId,
  label: TrimmedNonEmptyString,
  host: DevinSshHostName,
  user: Schema.optionalKey(DevinSshUserName),
  port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  /** Path to a system key file on this machine; never key material, never a password. */
  identityFile: Schema.optionalKey(DevinSshPath),
  /** Default working directory on the host for sessions and diffs. */
  remoteCwd: Schema.optionalKey(DevinSshPath),
  /** Devin CLI on the host; defaults to `devin` on its PATH. */
  devinCommand: Schema.optionalKey(DevinSshCommand),
});
export type DevinSshHost = typeof DevinSshHost.Type;

export const DevinSshHosts = Schema.Array(DevinSshHost).check(
  Schema.makeFilter(
    (hosts: ReadonlyArray<DevinSshHost>) =>
      new Set(hosts.map((host) => host.id)).size === hosts.length ||
      "Devin SSH host ids must be unique.",
  ),
);
export type DevinSshHosts = typeof DevinSshHosts.Type;

export const DevinSshTestHostInput = Schema.Struct({
  hostId: DevinSshHostId,
});
export type DevinSshTestHostInput = typeof DevinSshTestHostInput.Type;

/**
 * A failed connection is a result, not a transport error, so the UI
 * can show exactly why: `ok: false` with the ssh/CLI diagnostic.
 */
export const DevinSshTestHostResult = Schema.Struct({
  hostId: DevinSshHostId,
  ok: Schema.Boolean,
  devinVersion: Schema.optionalKey(Schema.String),
  /** First line of `devin auth status` on the host, when that command answers. */
  authStatus: Schema.optionalKey(Schema.String),
  detail: Schema.String,
});
export type DevinSshTestHostResult = typeof DevinSshTestHostResult.Type;

export const DevinSshSessionStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "terminated",
]);
export type DevinSshSessionStatus = typeof DevinSshSessionStatus.Type;

export const DevinSshSession = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  hostId: DevinSshHostId,
  status: DevinSshSessionStatus,
  remoteCwd: Schema.optionalKey(Schema.String),
  startedAt: Schema.String,
  finishedAt: Schema.optionalKey(Schema.String),
  exitCode: Schema.optionalKey(Schema.Number),
  /** Tail of the remote output (stdout and stderr interleaved), capped server-side. */
  output: Schema.String,
  error: Schema.optionalKey(Schema.String),
});
export type DevinSshSession = typeof DevinSshSession.Type;

export const DevinSshStartSessionInput = Schema.Struct({
  hostId: DevinSshHostId,
  prompt: TrimmedNonEmptyString,
  /** Local repository root; its declared `.srp/` context joins the instruction. */
  cwd: Schema.optionalKey(TrimmedNonEmptyString),
  /** Overrides the host's default remote working directory for this session. */
  remoteCwd: Schema.optionalKey(DevinSshPath),
});
export type DevinSshStartSessionInput = typeof DevinSshStartSessionInput.Type;

export const DevinSshGetSessionInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
});
export type DevinSshGetSessionInput = typeof DevinSshGetSessionInput.Type;

export const DevinSshTerminateSessionInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
});
export type DevinSshTerminateSessionInput = typeof DevinSshTerminateSessionInput.Type;

export const DevinSshGateProposalInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  /** Local repository root whose SRP declaration judges the remote diff. */
  cwd: TrimmedNonEmptyString,
  /** Overrides the session/host remote working directory for the diff. */
  remoteCwd: Schema.optionalKey(DevinSshPath),
  /**
   * Explicit human approval. Omitted/false only evaluates; true also
   * records acceptance, which a blocked verdict still refuses.
   */
  approved: Schema.optionalKey(Schema.Boolean),
});
export type DevinSshGateProposalInput = typeof DevinSshGateProposalInput.Type;

export const DevinSshGateProposalResult = Schema.Struct({
  verdict: DevinCloudGateVerdict,
  /** The remote `git diff` the verdict judged, capped server-side. */
  diff: Schema.String,
  diffTruncated: Schema.Boolean,
  /** True only when approval was given and the gate let it through. */
  accepted: Schema.Boolean,
});
export type DevinSshGateProposalResult = typeof DevinSshGateProposalResult.Type;
