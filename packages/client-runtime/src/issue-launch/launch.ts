/**
 * Start chat and Run pipeline from any tracker's issue, shared by web, mobile and Nitro; keep the
 * exports stable. Every builder follows `issueLaunchSupport`: an older server takes only Linear.
 *
 * @module issue-launch/launch
 */
import {
  issueTrackerBindingScopes,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ComposerContextRecord,
  type EnvironmentId,
  type IssueContextRecord,
  type IssueDetail,
  type IssueRef,
  type IssueTrackerConnectionList,
  type IssueTrackerKind,
  type LinearIssueContextRecord,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type PipelineRunIssue,
  type ProjectId,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { issueBranchValues, resolveIssueBranchName } from "@t3tools/shared/issueBranchName";
import {
  buildIssueContextRecord,
  buildIssueMarkdown,
  buildIssuePrompt,
  buildLegacyLinearIssueContextRecord,
  formatTokenEstimate,
  issueLaunchGaps,
} from "@t3tools/shared/issueLaunch";
import * as Schema from "effect/Schema";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { sourceControlClients } from "../sourceControlClients.ts";
import { issueTrackerBindings } from "../state/issueTrackers.ts";

export type IssueLaunchWorkspace = "worktree" | "local";

// ── Server support ────────────────────────────────────────────────────────

/** What the server a launch runs on accepts. Read from its config; null config is an old server. */
export interface IssueLaunchSupport {
  /** Takes the `issue` record and `issue` on a pipeline start, and links pipeline runs itself. */
  readonly issueLaunch: boolean;
  /** The server's branch template per tracker kind. */
  readonly branchTemplates: Readonly<Record<string, string>>;
}

export function issueLaunchSupport(
  config: Pick<ServerConfig, "issueLaunch" | "settings"> | null | undefined,
): IssueLaunchSupport {
  return {
    issueLaunch: config?.issueLaunch === true,
    branchTemplates: config?.settings.issueBranchTemplates ?? {},
  };
}

/** Any tracker's issue on a server with `issueLaunch`; only Linear's on an older one. */
export function canLaunchFromIssue(
  detail: Pick<IssueDetail, "tracker">,
  support: Pick<IssueLaunchSupport, "issueLaunch">,
): boolean {
  return support.issueLaunch || detail.tracker === "linear";
}

// ── Tracker naming ────────────────────────────────────────────────────────

const STANDALONE_TRACKER_NAMES: Readonly<Record<string, string>> = {
  linear: "Linear",
  jira: "Jira",
};

/** How people name a tracker: a git host's own name, a standalone tracker's, else its kind. */
export function issueTrackerName(tracker: string): string {
  return sourceControlClients.find(tracker)?.label ?? STANDALONE_TRACKER_NAMES[tracker] ?? tracker;
}

/** A git host's issue belongs to the repository it was read through. */
export function isGitHostTracker(tracker: string): boolean {
  return sourceControlClients.find(tracker) !== undefined;
}

/**
 * The scope a related issue (parent, sub-issue, blocker) is read through. A git host's sits in the
 * same repository; a Linear or Jira key `OPS-3` names its team or project, which may differ.
 */
export function relatedIssueScope(
  issue: { readonly tracker: string; readonly scope: string },
  key: string,
): string {
  if (isGitHostTracker(issue.tracker)) return issue.scope;
  return /^([A-Za-z][A-Za-z0-9_]*)-\d+$/u.exec(key)?.[1] ?? issue.scope;
}

/**
 * What a launch from this issue leaves out because the tracker does not report it, as one short
 * sentence, or null when it carries everything.
 */
export function issueLaunchGapNote(
  detail: Pick<IssueDetail, "tracker" | "subIssues" | "blockedBy">,
  resolve: M = mFallback,
): string | null {
  const gaps = issueLaunchGaps(detail);
  const tracker = issueTrackerName(detail.tracker);
  if (gaps.subIssues && gaps.blockers) {
    return resolve(msg`Sub-issues and blockers aren't available from ${{ tracker }}.`);
  }
  if (gaps.subIssues) return resolve(msg`Sub-issues aren't available from ${{ tracker }}.`);
  if (gaps.blockers) return resolve(msg`Blockers aren't available from ${{ tracker }}.`);
  return null;
}

// ── Branch ────────────────────────────────────────────────────────────────

/**
 * The branch a launch works on, by the server's template for this tracker, else the tracker's own
 * name, else `{user}/{key}-{title}`. An old server has no templates: Linear's own name, as before.
 */
export function issueLaunchBranchName(
  detail: IssueDetail,
  support: Pick<IssueLaunchSupport, "branchTemplates">,
): string {
  return resolveIssueBranchName({
    template: support.branchTemplates[detail.tracker],
    trackerBranchName: detail.branchName,
    values: issueBranchValues(detail),
  });
}

// ── Context record ────────────────────────────────────────────────────────

export type IssueLaunchContextRecord = IssueContextRecord | LinearIssueContextRecord;

/** The record a launch attaches: the generic one, or Linear's legacy one for an old server. */
function buildIssueLaunchRecord(
  detail: IssueDetail,
  input: { readonly branchName: string; readonly support: Pick<IssueLaunchSupport, "issueLaunch"> },
): IssueLaunchContextRecord {
  return input.support.issueLaunch
    ? buildIssueContextRecord(detail, {
        trackerName: issueTrackerName(detail.tracker),
        branchName: input.branchName,
      })
    : buildLegacyLinearIssueContextRecord(detail);
}

const isIssueLaunchRecord = (record: ComposerContextRecord): record is IssueLaunchContextRecord =>
  record.kind === "issue" || record.kind === "linear-issue";

/** The issue records among a message's or draft's context. */
function issueLaunchRecords(
  records: ReadonlyArray<ComposerContextRecord>,
): IssueLaunchContextRecord[] {
  return records.filter(isIssueLaunchRecord);
}

// ── Draft ─────────────────────────────────────────────────────────────────

/**
 * A draft started from an issue: what to link once it is sent. The issue reference is the one
 * the Issues page read it through, so the link opens the same issue again. Field names predate
 * other trackers and stay, so drafts saved before still decode.
 */
export const IssueLaunchDraft = Schema.Struct({
  /** The issue key, as the context record carries it. */
  issueId: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  url: Schema.String,
  tracker: Schema.String,
  host: Schema.String,
  scope: Schema.String,
  projectId: Schema.String,
  /** The branch a new worktree takes, with a free `-2` suffix if taken; empty for none. */
  branchName: Schema.String,
});
export type IssueLaunchDraft = typeof IssueLaunchDraft.Type;

export function draftIssueOf(detail: IssueDetail, branchName: string): IssueLaunchDraft {
  return {
    issueId: detail.key,
    identifier: detail.displayKey,
    title: detail.title,
    url: detail.url,
    tracker: detail.tracker,
    host: detail.host,
    scope: detail.scope,
    projectId: detail.projectId,
    branchName,
  };
}

type IssueLaunchIdentity = Pick<IssueLaunchDraft, "issueId" | "tracker" | "host" | "scope">;

/**
 * Whether a record is the launch's issue. A git host's key is only the number, so the repository
 * must match too. Compared by field, not `contextId`, so drafts saved under an older id still
 * match. Linear's legacy record names no host or scope.
 */
function isLaunchIssueRecord(record: IssueLaunchContextRecord, launch: IssueLaunchIdentity) {
  if (record.kind === "linear-issue") {
    return launch.tracker === "linear" && record.issueId === launch.issueId;
  }
  return (
    record.tracker === launch.tracker &&
    record.host.toLowerCase() === launch.host.toLowerCase() &&
    record.scope.toLowerCase() === launch.scope.toLowerCase() &&
    record.key === launch.issueId
  );
}

/** A draft's launch counts only while its issue is still attached; removing the chip opts out. */
export function attachedLaunchIssue<Launch extends IssueLaunchIdentity>(
  launch: Launch | null | undefined,
  records: ReadonlyArray<ComposerContextRecord>,
): Launch | null {
  if (!launch) return null;
  return issueLaunchRecords(records).some((record) => isLaunchIssueRecord(record, launch))
    ? launch
    : null;
}

/**
 * The `linkIssue` command input that ties a new thread to the issue. `projectId` is the thread's
 * own project on its machine, which reads the issue when the link is opened there.
 */
export function issueLinkInput(input: {
  readonly issue: IssueLaunchDraft;
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId;
}) {
  const { issue } = input;
  return {
    threadId: input.threadId,
    tracker: issue.tracker as IssueRef["tracker"],
    host: issue.host,
    scope: issue.scope,
    key: issue.issueId,
    projectId: input.projectId ?? (issue.projectId as ProjectId),
    url: issue.url,
    displayKey: issue.identifier,
    title: issue.title,
    source: "manual" as const,
  };
}

/** Where a chat from an issue starts: a new worktree off the project's base, or the checkout. */
function resolveIssueChatWorkspace(workspace: IssueLaunchWorkspace) {
  return workspace === "worktree"
    ? ({ envMode: "worktree", branch: null, worktreePath: null } as const)
    : ({ envMode: "local", branch: null, worktreePath: null } as const);
}

/**
 * Everything a chat started from an issue needs: the attached context record, where it runs, the
 * prompt, and the draft record. `formatReference` renders the client's inline chip for the record.
 * `detail.projectId` must already be the launch project.
 */
export function buildIssueChatLaunchPlan(input: {
  readonly detail: IssueDetail;
  readonly workspace: IssueLaunchWorkspace;
  readonly support: IssueLaunchSupport;
  readonly formatReference: (record: IssueLaunchContextRecord) => string;
}) {
  const branchName = issueLaunchBranchName(input.detail, input.support);
  const record = buildIssueLaunchRecord(input.detail, { branchName, support: input.support });
  return {
    record,
    branchName,
    workspace: resolveIssueChatWorkspace(input.workspace),
    prompt: `${input.formatReference(record)}\n\n${buildIssuePrompt(input.detail, issueTrackerName(input.detail.tracker))}`,
    draftIssue: draftIssueOf(input.detail, branchName),
  };
}

export type IssueChatLaunchPlan = ReturnType<typeof buildIssueChatLaunchPlan>;

// ── Launch project ────────────────────────────────────────────────────────

/** Names a scope's remembered launch project; scope keys repeat across environments. */
export function launchProjectChoiceKey(
  environmentId: EnvironmentId,
  tracker: IssueTrackerKind,
  scope: string,
): string {
  return `${environmentId} ${tracker} ${scope.toLowerCase()}`;
}

/** The projects bound to a tracker's scope with any of its accounts. */
function projectsBoundToIssueScope(
  connections: IssueTrackerConnectionList | null | undefined,
  tracker: IssueTrackerKind,
  scope: string,
): ReadonlyArray<ProjectId> {
  const wanted = scope.toLowerCase();
  return Object.entries(issueTrackerBindings(connections))
    .filter(
      ([, binding]) =>
        binding.tracker === tracker &&
        issueTrackerBindingScopes(binding).some((entry) => entry.toLowerCase() === wanted),
    )
    .map(([projectId]) => projectId as ProjectId);
}

/**
 * Where a launch from an issue starts: the project bound to its scope, else for a git host's issue
 * the project it was read through, else the one picked for the scope before on this device while
 * it still exists. Null asks. `bound` is true when the person need not pick.
 */
export function resolveLaunchProject(input: {
  readonly bound: ReadonlyArray<ProjectId>;
  /** A git host issue's own project; null for a standalone tracker. */
  readonly own?: ProjectId | null;
  readonly remembered: string | null | undefined;
  readonly available: ReadonlyArray<ProjectId>;
}): { readonly projectId: ProjectId | null; readonly bound: boolean } {
  const bound = input.bound.find((projectId) => input.available.includes(projectId));
  if (bound !== undefined) return { projectId: bound, bound: true };
  const own = input.own == null ? undefined : input.available.find((id) => id === input.own);
  if (own !== undefined) return { projectId: own, bound: true };
  const remembered = input.available.find((projectId) => projectId === input.remembered);
  return { projectId: remembered ?? null, bound: false };
}

/** `resolveLaunchProject` for one issue on one environment, from its tracker connections. */
export function resolveIssueLaunchProject(input: {
  readonly detail: Pick<IssueDetail, "tracker" | "scope" | "projectId">;
  readonly connections: IssueTrackerConnectionList | null | undefined;
  readonly remembered: string | null | undefined;
  readonly available: ReadonlyArray<ProjectId>;
}) {
  return resolveLaunchProject({
    bound: projectsBoundToIssueScope(input.connections, input.detail.tracker, input.detail.scope),
    own: isGitHostTracker(input.detail.tracker) ? input.detail.projectId : null,
    remembered: input.remembered,
    available: input.available,
  });
}

// Read the old key, write the new one: picks made before other trackers carry over.
const LAUNCH_PROJECTS_KEY = "t3code:issue-launch:launch-projects:v1";
const LEGACY_LAUNCH_PROJECTS_KEY = "t3code:linear:launch-projects:v1";

function readChoices(storage: Pick<Storage, "getItem"> | undefined): Record<string, unknown> {
  const parse = (key: string): Record<string, unknown> => {
    try {
      const parsed: unknown = JSON.parse(storage?.getItem(key) ?? "{}");
      return typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  };
  return { ...parse(LEGACY_LAUNCH_PROJECTS_KEY), ...parse(LAUNCH_PROJECTS_KEY) };
}

export function readLaunchProjectChoice(
  storage: Pick<Storage, "getItem"> | undefined,
  key: string,
): string | null {
  const value = readChoices(storage)[key];
  return typeof value === "string" ? value : null;
}

export function writeLaunchProjectChoice(
  storage: Pick<Storage, "getItem" | "setItem"> | undefined,
  key: string,
  projectId: ProjectId,
): void {
  try {
    storage?.setItem(
      LAUNCH_PROJECTS_KEY,
      JSON.stringify({ ...readChoices(storage), [key]: projectId }),
    );
  } catch {
    // Remembering the pick is a convenience; the launch still asks next time.
  }
}

// ── Pipeline ──────────────────────────────────────────────────────────────

// Pipelines have a different id on every machine, so the last used one is remembered by name.
const LAST_USED_PIPELINE_KEY = "t3code:issue-launch:last-pipeline-name:v1";
const LEGACY_LAST_USED_PIPELINE_KEY = "t3code:linear:last-pipeline-name:v1";

/** The pipeline last started from an issue on this device; null when none or storage fails. */
export function readLastUsedPipelineName(
  storage: Pick<Storage, "getItem"> | undefined,
): string | null {
  try {
    return (
      storage?.getItem(LAST_USED_PIPELINE_KEY) ??
      storage?.getItem(LEGACY_LAST_USED_PIPELINE_KEY) ??
      null
    );
  } catch {
    return null;
  }
}

export function writeLastUsedPipelineName(
  storage: Pick<Storage, "setItem"> | undefined,
  pipelineName: string,
): void {
  try {
    storage?.setItem(LAST_USED_PIPELINE_KEY, pipelineName);
  } catch {
    // The "Last used" hint is a convenience; losing it must not block a launch.
  }
}

/** The text the first step receives. Text the person edited wins over the generated version. */
export function pipelineInputText(input: {
  readonly detail: IssueDetail;
  readonly edited: string | null;
  readonly branchName: string;
}): string {
  return (
    input.edited ??
    buildIssueMarkdown(input.detail, {
      trackerName: issueTrackerName(input.detail.tracker),
      branchName: input.branchName,
    })
  );
}

/** Size of the input; `startable` when it is non-empty and within the limit. */
export function pipelineInputSummary(text: string, resolve: M = mFallback) {
  const tokens = formatTokenEstimate(text.length);
  const overLimit = text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  return {
    tokens,
    overLimit,
    startable: text.trim().length > 0 && !overLimit,
    sizeLabel: overLimit
      ? resolve(
          msg`${{ tokens }} · over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US") }} character limit`,
        )
      : tokens,
  };
}

export function pipelineWorkspaceStrategy(input: {
  readonly workspace: IssueLaunchWorkspace;
  /** The project's current branch, when known. */
  readonly baseRef: string | null;
  readonly branchName: string;
}): OrchestrationV2ThreadLaunchWorkspaceStrategy {
  if (input.workspace === "local") return { type: "root" };
  // "HEAD" starts the worktree where the checkout is when no branch is known yet.
  return {
    type: "worktree",
    baseRef: input.baseRef ?? "HEAD",
    ...(input.branchName.length > 0 ? { branch: input.branchName, freeBranchName: true } : {}),
  };
}

/**
 * The issue a pipeline start names so the server links its parent thread; `projectId` is the
 * run's project on the machine that runs it. Null for a server without `issueLaunch`, where the
 * client links the parent thread itself with `issueLinkInput`.
 */
export function pipelineRunIssue(
  detail: IssueDetail,
  projectId: ProjectId,
  support: Pick<IssueLaunchSupport, "issueLaunch">,
): PipelineRunIssue | null {
  if (!support.issueLaunch) return null;
  return {
    projectId,
    tracker: detail.tracker,
    host: detail.host,
    scope: detail.scope,
    key: detail.key,
    url: detail.url,
    displayKey: detail.displayKey,
    title: detail.title,
  };
}
