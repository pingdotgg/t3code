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

export function matchesIssueFilterQuery(
  needle: string,
  ...fields: ReadonlyArray<string | null | undefined>
): boolean {
  return needle.length === 0 || fields.some((field) => field?.toLowerCase().includes(needle));
}

export function issueFilterLabelChoices(
  known: ReadonlyArray<IssueLabelChoice>,
  selected: ReadonlyArray<string>,
  query: string,
): ReadonlyArray<IssueLabelChoice> {
  const needle = query.trim().toLowerCase();
  const picked = new Set(selected);
  const knownNames = new Set(known.map((label) => label.name));
  // Unoffered picks lead so one the tracker's first page lacks can still be seen and cleared.
  const combined: ReadonlyArray<IssueLabelChoice> = [
    ...[...picked]
      .filter((name) => !knownNames.has(name))
      .map((name) => ({ name, description: null, color: null })),
    ...known,
  ];
  return combined
    .filter((label) => matchesIssueFilterQuery(needle, label.name, label.description))
    .filter((label, index) => index < VISIBLE_CHOICES || picked.has(label.name));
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
    ...searched,
    ...known.filter((actor) => !found.has(actor.login)),
  ];
  return combined
    .filter(
      (actor) => found.has(actor.login) || matchesIssueFilterQuery(needle, actor.login, actor.name),
    )
    .filter((actor, index) => index < VISIBLE_CHOICES || actor.login === selected);
}
