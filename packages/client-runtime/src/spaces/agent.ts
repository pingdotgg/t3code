import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { EnvironmentId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import { isListedThreadLineage } from "@t2code/contracts/orchestrationV2";
import {
  SpaceCommentError,
  SpaceLimitExceededError,
  SpaceNotFoundError,
  SpaceValidationError,
  SpacesUnavailableError,
  type SpaceActor,
  type SpaceAgentAskAction,
  type SpaceBlockId,
  type SpacePageRevisionEntry,
  type SpacePageRevisionsResult,
  type SpacePageSessionReason,
} from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";

import type { ComposerThreadCandidate, ComposerProjectCandidate } from "../composerThreadItems.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import { errorI18nMessage, resolveMarkedText } from "../errors/translatable.ts";
import { copyTitle } from "./copyTitle.ts";
import { spaceCommentThreadChoices } from "./comments.ts";

const TITLE_CHARACTERS = 80;
const DEFAULT_MAX_TITLE_BYTES = 512;
const SEEN_REVISIONS_MAX = 200;

/** Blocks agents changed in revisions newer than `sinceRevision`. */
export function spaceAgentChanges(
  entries: readonly SpacePageRevisionEntry[],
  sinceRevision: number,
): {
  readonly blockIds: ReadonlySet<SpaceBlockId>;
  readonly many: boolean;
  readonly agents: readonly SpaceActor[];
} {
  const blockIds = new Set<SpaceBlockId>();
  const agents = new Map<string, SpaceActor>();
  let many = false;
  for (const entry of entries) {
    const actor = entry.actor;
    if (entry.revision <= sinceRevision || actor?.kind !== "agent" || actor.sync) continue;
    for (const id of entry.blockIds) blockIds.add(id);
    if (entry.blockCount > entry.blockIds.length) many = true;
    const key = actor.threadId ?? actor.label ?? "";
    if (!agents.has(key)) agents.set(key, actor);
  }
  return { blockIds, many, agents: [...agents.values()] };
}

/** The revision that produced the page as it is now; null when the newest retained one is older. */
export function spaceLatestEdit(
  result: Pick<SpacePageRevisionsResult, "revision" | "entries">,
): SpacePageRevisionEntry | null {
  const newest = result.entries[0];
  return newest !== undefined && newest.revision === result.revision ? newest : null;
}

export function spaceActorLabel(
  actor: SpaceActor,
  names: { readonly providerName?: string | undefined },
  resolve: M = mSource,
): string {
  if (actor.kind === "user") return resolve(msg("you"));
  const named = names.providerName?.trim() || actor.label?.trim();
  return named ? named : resolve(msg("an agent"));
}

export type SpacePageSessionStatus =
  | "queued"
  | "running"
  | "needs_input"
  | "done"
  | "failed"
  | "cancelled"
  | "unknown";

/** A session's state from its thread shell; `unknown` while the shell is not loaded. */
export function spacePageSessionStatus(
  shell:
    | Pick<EnvironmentThreadShell, "latestRun" | "hasPendingApprovals" | "hasPendingUserInput">
    | undefined,
): SpacePageSessionStatus {
  if (shell === undefined) return "unknown";
  if (shell.hasPendingApprovals || shell.hasPendingUserInput) return "needs_input";
  switch (shell.latestRun?.status) {
    case undefined:
      return "unknown";
    case "queued":
      return "queued";
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "cancelled";
  }
}

export function spacePageSessionStatusLabel(
  status: SpacePageSessionStatus,
  resolve: M = mSource,
): string {
  switch (status) {
    case "queued":
      return resolve(msg("Queued"));
    case "running":
      return resolve(msg("Working"));
    case "needs_input":
      return resolve(msg("Needs input"));
    case "done":
      return resolve(msg("Done"));
    case "failed":
      return resolve(msg("Failed"));
    case "cancelled":
      return resolve(msg("Stopped"));
    case "unknown":
      return resolve(msg("Status unknown"));
  }
}

const REASON_ORDER: readonly SpacePageSessionReason[] = [
  "edited",
  "asked",
  "comment",
  "referenced",
];

/** Why a session is listed; a mention in chat adds nothing once the session was asked or sent a comment. */
export function spacePageSessionReasonLabel(
  reasons: readonly SpacePageSessionReason[],
  resolve: M = mSource,
): string {
  const direct = reasons.includes("asked") || reasons.includes("comment");
  return REASON_ORDER.filter(
    (reason) => reasons.includes(reason) && !(reason === "referenced" && direct),
  )
    .map((reason) => {
      switch (reason) {
        case "edited":
          return resolve(msg("Edited this page"));
        case "asked":
          return resolve(msg("Asked about this page"));
        case "comment":
          return resolve(msg("Comment sent"));
        case "referenced":
          return resolve(msg("Referenced in chat"));
      }
    })
    .join(", ");
}

export function spaceAskActionLabel(action: SpaceAgentAskAction, resolve: M = mSource): string {
  switch (action) {
    case "improve":
      return resolve(msg("Improve"));
    case "shorten":
      return resolve(msg("Shorten"));
    case "fix_grammar":
      return resolve(msg("Fix grammar"));
    case "summarize":
      return resolve(msg("Summarize"));
    case "translate":
      return resolve(msg("Translate"));
    case "draft":
      return resolve(msg("Draft"));
  }
}

export const SpaceAskTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
  Schema.Struct({ kind: Schema.Literal("new"), projectId: ProjectId }),
]);
export type SpaceAskTarget = typeof SpaceAskTarget.Type;

/** The session each environment's asks went to last, by environment id. */
export const SpaceAskTargetMemory = Schema.Record(EnvironmentId, SpaceAskTarget);
export type SpaceAskTargetMemory = typeof SpaceAskTargetMemory.Type;

/**
 * Where an ask goes: the remembered session or project while it still exists, else the newest
 * session, else the first project. Never another environment's.
 */
export function resolveSpaceAskTarget(input: {
  readonly remembered: SpaceAskTargetMemory | undefined;
  readonly shells: ReadonlyArray<ComposerThreadCandidate>;
  readonly projects: ReadonlyArray<ComposerProjectCandidate>;
  readonly environmentId: EnvironmentId;
}): SpaceAskTarget | null {
  const usableProjects = input.projects.filter(
    (project) =>
      project.environmentId === input.environmentId && !project.archivedAt && !project.isScratch,
  );
  const remembered = input.remembered?.[input.environmentId];
  if (remembered?.kind === "thread") {
    const live = input.shells.some(
      (shell) =>
        shell.environmentId === input.environmentId &&
        shell.id === remembered.threadId &&
        shell.archivedAt === null &&
        isListedThreadLineage(shell.lineage),
    );
    if (live) return remembered;
  } else if (remembered?.kind === "new") {
    if (usableProjects.some((project) => project.id === remembered.projectId)) return remembered;
  }
  const recent = spaceCommentThreadChoices({
    shells: input.shells,
    environmentId: input.environmentId,
    query: "",
    now: 0,
  })[0];
  if (recent !== undefined) return { kind: "thread", threadId: recent.thread.threadId };
  const project = usableProjects[0];
  return project === undefined ? null : { kind: "new", projectId: project.id };
}

/** `seen` with `key` at `revision` and newest; only the `max` most recently set keys stay. */
export function withSeenRevision(
  seen: Readonly<Record<string, number>>,
  key: string,
  revision: number,
  max = SEEN_REVISIONS_MAX,
): Record<string, number> {
  const next = Object.entries(seen).filter(([existing]) => existing !== key);
  next.push([key, revision]);
  return Object.fromEntries(next.slice(Math.max(0, next.length - max)));
}

const clipTitle = (text: string, maxTitleBytes: number) =>
  copyTitle(
    Array.from(text.trim()).slice(0, TITLE_CHARACTERS).join("").trim(),
    (t) => t,
    maxTitleBytes,
  );

/** A new page's title from what it is for: the first line, clipped. */
export function draftPageTitle(prompt: string, maxTitleBytes = DEFAULT_MAX_TITLE_BYTES): string {
  const line = prompt.split(/\r?\n/).find((candidate) => candidate.trim().length > 0) ?? "";
  return clipTitle(line, maxTitleBytes);
}

const isCommentError = Schema.is(SpaceCommentError);
const isNotFound = Schema.is(SpaceNotFoundError);
const isLimit = Schema.is(SpaceLimitExceededError);
const isValidation = Schema.is(SpaceValidationError);
const isUnavailable = Schema.is(SpacesUnavailableError);

/** Ask copy for a failed send; the comment errors it reuses talk about comments, so their text is not shown. */
export function spaceAskErrorMessage(error: unknown, resolve: M = mSource): string {
  const marked = errorI18nMessage(error);
  if (marked !== undefined) return resolveMarkedText(marked, resolve);
  if (isCommentError(error)) {
    switch (error.reason) {
      case "thread_archived":
        return resolve(msg("That session is archived. Choose another."));
      case "thread_not_found":
        return resolve(msg("That session no longer exists. Choose another."));
      case "project_not_found":
        return resolve(msg("That project no longer exists. Choose another."));
      case "no_default_model":
        return resolve(msg("That project has no default model. Choose another or set one."));
      default:
        return resolve(msg("Couldn't send this to the session. Try again."));
    }
  }
  if (isNotFound(error)) return resolve(msg("This page or block no longer exists."));
  if (isLimit(error) || isValidation(error))
    return resolve(msg("That request is too long or not valid."));
  if (isUnavailable(error)) return resolve(msg("This server can't ask agents about pages."));
  return resolve(msg("Couldn't send this to the session. Try again."));
}
