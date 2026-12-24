import { SourceControlProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import type { ChangeRequest } from "@t3tools/contracts";

/** Forgejo marks a draft by its title; these are its default `WORK_IN_PROGRESS_PREFIXES`. */
const FORGEJO_WIP_PREFIX = /^\s*(?:\[WIP\]|WIP:)\s*/iu;

/** Forgejo truncates pull request titles to 255 UTF-8 bytes on create and edit. */
export const FORGEJO_TITLE_MAX_BYTES = 255;

export const isForgejoWipTitle = (title: string): boolean => FORGEJO_WIP_PREFIX.test(title);

export const addForgejoWipPrefix = (title: string): string =>
  isForgejoWipTitle(title) ? title : `WIP: ${title.trimStart()}`;

export const stripForgejoWipPrefix = (title: string): string =>
  title.replace(FORGEJO_WIP_PREFIX, "");

export const exceedsForgejoTitleByteLimit = (title: string): boolean =>
  Buffer.byteLength(title, "utf8") > FORGEJO_TITLE_MAX_BYTES;

const Repository = Schema.Struct({
  full_name: Schema.String,
  owner: Schema.Struct({ login: Schema.String }),
});
const Branch = Schema.Struct({
  ref: Schema.String,
  label: Schema.optional(Schema.String),
  sha: Schema.String,
  repo: Schema.NullOr(Repository),
});
// Once a pull request's head branch is deleted, Forgejo reports `ref` as `refs/pull/<N>/head`
// and keeps the branch name only in `label`. An AGit pull request (`flow` 1) has no branch, only a
// `user/topic` label, and without `repo` (a deleted fork) the label could name any repository's
// branch, so the ref stays in both cases.
export function forgejoHeadBranch(pr: {
  readonly flow?: number | undefined;
  readonly head: {
    readonly ref: string;
    readonly label?: string | undefined;
    readonly repo: unknown;
  };
}) {
  const { ref, label, repo } = pr.head;
  return ref.startsWith("refs/pull/") && label && repo !== null && pr.flow !== 1 ? label : ref;
}
export const ForgejoPullRequestSchema = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.String,
  merged: Schema.Boolean,
  draft: Schema.optional(Schema.Boolean),
  flow: Schema.optional(Schema.Int),
  base: Branch,
  head: Branch,
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.OptionFromNullOr(Schema.DateTimeUtcFromString)),
});
export function toForgejoChangeRequest(raw: typeof ForgejoPullRequestSchema.Type): ChangeRequest {
  return {
    provider: SourceControlProviderKind.make("forgejo"),
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    state: raw.merged ? "merged" : raw.state === "closed" ? "closed" : "open",
    isDraft: raw.draft ?? isForgejoWipTitle(raw.title),
    baseRefName: raw.base.ref,
    headRefName: forgejoHeadBranch(raw),
    ...(raw.head.sha.trim().length > 0 ? { headSha: raw.head.sha.trim() } : {}),
    closedAt: raw.closed_at ?? null,
    mergedAt: raw.merged_at ?? null,
    updatedAt: raw.updated_at ?? Option.none(),
    isCrossRepository:
      raw.base.repo !== null &&
      (raw.head.repo === null ||
        raw.head.repo.full_name.toLowerCase() !== raw.base.repo.full_name.toLowerCase()),
    headRepositoryNameWithOwner: raw.head.repo?.full_name ?? null,
    headRepositoryOwnerLogin: raw.head.repo?.owner.login ?? null,
  };
}
