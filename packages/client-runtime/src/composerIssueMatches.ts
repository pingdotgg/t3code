import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
  type IssueRef,
} from "@t3tools/contracts/issue";
import * as Schema from "effect/Schema";

export interface ComposerIssueMenuItem {
  readonly id: string;
  readonly type: "issue";
  readonly issue: Pick<IssueListEntry, "key" | "displayKey" | "url" | "title">;
  readonly label: string;
  readonly description: string;
}

const ISSUE_LIST_LIMIT = 100;
const ISSUE_RESULT_LIMIT = 12;

export function composerIssueListInput(projectId: ProjectId, query: string): IssueListInput {
  const text = query.trim();
  return {
    projectId,
    state: "all",
    limit: ISSUE_LIST_LIMIT,
    ...(!/^\d*$/u.test(text) ? { query: text.slice(0, 200) } : {}),
  };
}

/** GitHub's canonical issue number is a positive, unpadded integer. */
function canonicalIssueNumber(query: string): string | null {
  const text = query.trim();
  const number = Number(text);
  return /^\d+$/u.test(text) && Number.isSafeInteger(number) && number > 0 ? String(number) : null;
}

const isIssueOperationError = Schema.is(IssueOperationError);

export function isComposerIssueNotFound(failure: unknown): boolean {
  return isIssueOperationError(failure) && failure.reason === "not-found";
}

function sameRepository(scope: string, repository: string) {
  return scope.trim().toLowerCase() === repository.trim().toLowerCase();
}

/** GitHub's issue search does not interpret a bare number as an issue ID. */
export function composerExactIssueRef(
  list: IssueListResult | null,
  projectId: ProjectId,
  repository: string,
  query: string,
): IssueRef | null {
  const key = canonicalIssueNumber(query);
  if (!list || key === null) return null;
  const scopes = (list.scopes ?? list.entries).filter(
    (entry) =>
      entry.projectId === projectId &&
      entry.tracker === "github" &&
      sameRepository(entry.scope, repository),
  );
  const scope = scopes[0];
  if (!scope || scopes.some((entry) => entry.host !== scope.host)) return null;
  if (
    list.entries.some(
      (entry) =>
        entry.tracker === "github" &&
        entry.projectId === projectId &&
        sameRepository(entry.scope, repository) &&
        entry.key === key,
    )
  )
    return null;
  return {
    projectId,
    tracker: scope.tracker,
    scope: scope.scope,
    key,
    ...(scope.host ? { host: scope.host } : {}),
  };
}

export function composerIssueItems(input: {
  readonly entries: ReadonlyArray<IssueListEntry>;
  readonly exact: IssueListEntry | null;
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly query: string;
  readonly issueLabel: string;
}): ComposerIssueMenuItem[] {
  const query = canonicalIssueNumber(input.query) ?? input.query.trim();
  const numeric = /^\d*$/u.test(query);
  const unique = new Map<string, IssueListEntry>();
  for (const entry of [...(input.exact ? [input.exact] : []), ...input.entries]) {
    if (
      entry.projectId !== input.projectId ||
      entry.tracker !== "github" ||
      !sameRepository(entry.scope, input.repository)
    )
      continue;
    if (numeric && !entry.key.startsWith(query)) continue;
    const id = `issue:${entry.projectId}:${entry.host}:${entry.scope}:${entry.key}`;
    if (!unique.has(id)) unique.set(id, entry);
  }
  return [...unique.entries()]
    .sort(([, left], [, right]) => Number(right.key === query) - Number(left.key === query))
    .slice(0, ISSUE_RESULT_LIMIT)
    .map(([id, entry]) => ({
      id,
      type: "issue",
      issue: { key: entry.key, displayKey: entry.displayKey, url: entry.url, title: entry.title },
      label: entry.displayKey,
      description: `${input.issueLabel} · ${entry.title}`,
    }));
}

/** Keep exact matches above number prefixes, and keep both kinds visible in a broad search. */
export function mergeComposerForgeItems<T extends { readonly label: string }>(
  prs: ReadonlyArray<T>,
  issues: ReadonlyArray<ComposerIssueMenuItem>,
  query: string,
): Array<T | ComposerIssueMenuItem> {
  const number = canonicalIssueNumber(query);
  const exact = number === null ? null : `#${number}`;
  const result: Array<T | ComposerIssueMenuItem> = [];
  const limit = Math.max(prs.length, issues.length);
  for (let index = 0; index < limit; index++) {
    const pr = prs[index],
      issue = issues[index];
    if (issue && issue.label === exact) result.push(issue);
    if (pr) result.push(pr);
    if (issue && issue.label !== exact) result.push(issue);
  }
  return result;
}
