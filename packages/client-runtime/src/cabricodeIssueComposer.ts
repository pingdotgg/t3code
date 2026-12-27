/** The draft of a new issue, shared by every client's composer. */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  IssueCreateInput,
  type IssueListResult,
  type IssueTemplate,
} from "@t3tools/contracts/issue";
import * as Schema from "effect/Schema";

import { holdIssuePages, issueFilterScopes } from "./issueList.ts";
import type { EnvironmentProject } from "./state/models.ts";

export interface IssueComposerDraft {
  readonly title: string;
  readonly body: string;
  readonly labels: ReadonlyArray<string>;
  readonly assignees: ReadonlyArray<string>;
  /** What the draft started from; null for a blank issue. */
  readonly template: IssueTemplate | null;
}

export const EMPTY_ISSUE_DRAFT: IssueComposerDraft = {
  title: "",
  body: "",
  labels: [],
  assignees: [],
  template: null,
};

/** The cloud keeps one label per name, whatever its letter case. */
const sameName = (left: string) => (right: string) => left.toLowerCase() === right.toLowerCase();

/** Whether choosing another template would discard a body someone typed, so ask them first. */
export const issueTemplateDiscardsBody = (draft: IssueComposerDraft): boolean =>
  draft.body.trim() !== "" && draft.body !== draft.template?.body;

/** What someone chose themselves, then what the new template adds. */
const swapNames = (
  current: ReadonlyArray<string>,
  before: ReadonlyArray<string> = [],
  after: ReadonlyArray<string> = [],
): ReadonlyArray<string> => {
  const own = current.filter((name) => !before.some(sameName(name)));
  return [...own, ...after.filter((name) => !own.some(sameName(name)))];
};

/**
 * Starts the draft from a template, or from nothing with null. The body is replaced. The title,
 * labels and assignees someone added stay, and those of the template before go.
 */
export function applyIssueTemplateToDraft(
  draft: IssueComposerDraft,
  template: IssueTemplate | null,
): IssueComposerDraft {
  const before = draft.template;
  const typedTitle =
    before !== null && draft.title.startsWith(before.title)
      ? draft.title.slice(before.title.length)
      : draft.title;
  const prefix = template?.title ?? "";
  return {
    title: typedTitle.startsWith(prefix) ? typedTitle : prefix + typedTitle,
    body: template?.body ?? "",
    labels: swapNames(draft.labels, before?.labels, template?.labels),
    assignees: swapNames(draft.assignees, before?.assignees, template?.assignees),
    template,
  };
}

export const toggleIssueDraftLabel = (
  draft: IssueComposerDraft,
  label: string,
): IssueComposerDraft => ({
  ...draft,
  labels: draft.labels.some(sameName(label))
    ? draft.labels.filter((name) => !sameName(label)(name))
    : [...draft.labels, label],
});

export type IssueDraftProblem =
  | "title-missing"
  | "title-too-long"
  | "body-too-long"
  | "too-many-labels"
  | "too-many-assignees";

const { title, body, labels, assignees } = IssueCreateInput.fields;
const isTitle = Schema.is(title);
const isBody = Schema.is(body);
const isLabels = Schema.is(labels);
const isAssignees = Schema.is(assignees);

/** Why the draft cannot be sent yet; null when it can. */
export function issueDraftProblem(draft: IssueComposerDraft): IssueDraftProblem | null {
  const trimmed = draft.title.trim();
  // A template's prefix says nothing about the issue.
  if (trimmed === "" || trimmed === draft.template?.title.trim()) return "title-missing";
  if (!isTitle(trimmed)) return "title-too-long";
  if (!isBody(draft.body)) return "body-too-long";
  if (!isLabels(draft.labels)) return "too-many-labels";
  return isAssignees(draft.assignees) ? null : "too-many-assignees";
}

/** The repositories and teams of the listed projects whose tracker takes new issues. */
export function newIssueScopes(
  answers: ReadonlyArray<readonly [EnvironmentId, IssueListResult]>,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const held = holdIssuePages(answers, new Map());
  return issueFilterScopes(held, projects).flatMap(({ environmentId, input }) => {
    const capabilities = held
      .get(environmentId)
      ?.answer.trackers.find(
        ({ tracker, host }) =>
          tracker === input.tracker && host.toLowerCase() === input.host?.toLowerCase(),
      )?.capabilities;
    return capabilities?.create
      ? [{ id: JSON.stringify([environmentId, input]), environmentId, input, capabilities }]
      : [];
  });
}
