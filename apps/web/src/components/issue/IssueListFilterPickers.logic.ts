import { foldSearchText } from "@t3tools/shared/path";

export interface IssueLabelChoice {
  readonly name: string;
  readonly description?: string | null;
  readonly color: string | null;
}

export interface IssueAssigneeChoice {
  readonly login: string;
  readonly name: string | null;
}

export function matchesIssueFilterQuery(
  needle: string,
  ...fields: ReadonlyArray<string | null | undefined>
): boolean {
  if (needle.length === 0) return true;
  const folded = foldSearchText(needle);
  return fields.some((field) => field != null && foldSearchText(field).includes(folded));
}

export function issueFilterLabelChoices(
  known: ReadonlyArray<IssueLabelChoice>,
  selected: ReadonlyArray<string>,
  query: string,
): ReadonlyArray<IssueLabelChoice> {
  const needle = query.trim().toLowerCase();
  const knownNames = new Set(known.map((label) => label.name));
  // Unoffered picks lead so one the tracker's first page lacks can still be seen and cleared.
  const combined: ReadonlyArray<IssueLabelChoice> = [
    ...[...new Set(selected)]
      .filter((name) => !knownNames.has(name))
      .map((name) => ({ name, description: null, color: null })),
    ...known,
  ];
  return combined.filter((label) => matchesIssueFilterQuery(needle, label.name, label.description));
}

export function issueFilterAssigneeChoices(
  known: ReadonlyArray<IssueAssigneeChoice>,
  selected: string | undefined,
  query: string,
): ReadonlyArray<IssueAssigneeChoice> {
  const needle = query.trim().toLowerCase();
  const combined: ReadonlyArray<IssueAssigneeChoice> = [
    ...(selected !== undefined && !known.some((actor) => actor.login === selected)
      ? [{ login: selected, name: null }]
      : []),
    ...known,
  ];
  return combined.filter((actor) => matchesIssueFilterQuery(needle, actor.login, actor.name));
}
