import { foldSearchText } from "@t3tools/shared/path";

const VISIBLE_CHOICES = 30;

function visibleChoices<T>(choices: readonly T[], matches: (choice: T) => boolean): T[] {
  const visible: T[] = [];
  for (const choice of choices) {
    if (!matches(choice)) continue;
    visible.push(choice);
    if (visible.length === VISIBLE_CHOICES) break;
  }
  return visible;
}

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
  return visibleChoices(combined, (label) =>
    matchesIssueFilterQuery(needle, label.name, label.description),
  );
}

/** People the tracker's own search found match whatever the query reads, such as an email. */
export function issueFilterAssigneeChoices(
  known: ReadonlyArray<IssueAssigneeChoice>,
  selected: string | undefined,
  query: string,
  searched: ReadonlyArray<IssueAssigneeChoice> = [],
): ReadonlyArray<IssueAssigneeChoice> {
  const needle = query.trim().toLowerCase();
  const found = new Set(searched.map((actor) => actor.login));
  const listed = new Set(known.map((actor) => actor.login));
  const combined: ReadonlyArray<IssueAssigneeChoice> = [
    ...(selected !== undefined && !listed.has(selected) && !found.has(selected)
      ? [{ login: selected, name: null }]
      : []),
    ...known,
    ...searched.filter((actor) => !listed.has(actor.login)),
  ];
  return visibleChoices(
    combined,
    (actor) => found.has(actor.login) || matchesIssueFilterQuery(needle, actor.login, actor.name),
  );
}
