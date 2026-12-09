export const VISIBLE_CHOICES = 30;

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
  return combined
    .filter((actor) => matchesIssueFilterQuery(needle, actor.login, actor.name))
    .slice(0, VISIBLE_CHOICES);
}

export interface TeamIterationChoice {
  readonly name: string;
  readonly currentIteration?:
    | { readonly name: string; readonly finishDate?: string | undefined }
    | undefined;
}

/** A date's local day as YYYY-MM-DD. */
export const dayOf = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/**
 * The team's current iteration when its finish day is before `today`, which Azure DevOps keeps
 * reporting as current until somebody adds the next one. `endedOn` reads like "30 Oct".
 */
export function endedIteration(
  team: TeamIterationChoice,
  today: Date,
): { readonly name: string; readonly endedOn: string } | null {
  const current = team.currentIteration;
  const finish = current?.finishDate?.slice(0, 10);
  if (!current || !finish || !/^\d{4}-\d{2}-\d{2}$/.test(finish) || finish >= dayOf(today)) {
    return null;
  }
  const endedOn = new Date(`${finish}T00:00:00Z`);
  if (Number.isNaN(endedOn.getTime())) return null;
  return {
    name: current.name,
    endedOn: endedOn.toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      timeZone: "UTC",
    }),
  };
}
