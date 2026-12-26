import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueRef, type IssueScopeRef } from "@t3tools/contracts/issue";
import * as Schema from "effect/Schema";

import type { InEnvironment } from "../../services/SourceControlApi.ts";

/** An issue, as its environment's project reads it. */
export const IssueRefArgs = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  tracker: IssueTrackerKind,
  host: Schema.String,
  scope: Schema.String,
  key: Schema.String,
});
export type IssueRefArgs = typeof IssueRefArgs.Type;

export const IssueScopeArgs = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  tracker: IssueTrackerKind,
  host: Schema.String,
  scope: Schema.String,
});
export type IssueScopeArgs = typeof IssueScopeArgs.Type;

export function toIssueRef(ref: IssueRefArgs): InEnvironment<IssueRef> {
  return {
    environmentId: ref.environmentId,
    projectId: ref.projectId,
    tracker: ref.tracker,
    ...(ref.host.length === 0 ? {} : { host: ref.host }),
    scope: ref.scope,
    key: ref.key,
  };
}

export function toIssueScopeRef(ref: IssueScopeArgs): InEnvironment<IssueScopeRef> {
  return {
    environmentId: ref.environmentId,
    projectId: ref.projectId,
    tracker: ref.tracker,
    ...(ref.host.length === 0 ? {} : { host: ref.host }),
    scope: ref.scope,
  };
}

/**
 * apps/web's issueEntryKey: one row per project, so the same issue under two projects (or two
 * machines' clones) lists under each.
 */
export function issueRefKey(ref: {
  readonly projectId: string;
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
}): string {
  return `${ref.projectId}:${ref.tracker}:${ref.host.toLowerCase()}:${ref.scope.toLowerCase()}:${ref.key}`;
}

export function issueScopeKey(ref: {
  readonly tracker: string;
  readonly host?: string | undefined;
  readonly scope: string;
}): string {
  return `${ref.tracker}:${(ref.host ?? "").toLowerCase()}:${ref.scope.toLowerCase()}`;
}
