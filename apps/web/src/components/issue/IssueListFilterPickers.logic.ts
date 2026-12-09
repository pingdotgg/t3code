import { foldLatinDiacritics } from "@t3tools/shared/path";

const VISIBLE_CHOICES = 30;

export interface IssueLabelChoice {
  readonly name: string;
  readonly description?: string | null;
  readonly color: string | null;
}

export interface IssueAssigneeChoice {
  readonly login: string;
  readonly name: string | null;
}

function foldSearchText(text: string) {
  return text
    .toLowerCase()
    .normalize("NFC")
    .replace(/\p{Script=Latin}\p{M}*/gu, (letter) => foldLatinDiacritics(letter));
}

export function matchesIssueFilterQuery(
  needle: string,
  ...fields: ReadonlyArray<string | null | undefined>
): boolean {
  const folded = foldSearchText(needle);
  return (
    needle.length === 0 ||
    fields.some((field) => field != null && foldSearchText(field).includes(folded))
  );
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
  return combined
    .filter((label) => matchesIssueFilterQuery(needle, label.name, label.description))
    .slice(0, VISIBLE_CHOICES);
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
  return combined
    .filter(
      (actor) => found.has(actor.login) || matchesIssueFilterQuery(needle, actor.login, actor.name),
    )
    .slice(0, VISIBLE_CHOICES);
}
