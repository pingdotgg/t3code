import { useGT } from "gt-react";
import { ArrowDownUpIcon, ArrowDownWideNarrowIcon, ArrowUpNarrowWideIcon } from "lucide-react";

import { PullRequestCompactFilterMenu } from "~/components/pullRequest/PullRequestCompactFilterMenu";
import { nextWorkSort, workSortDescending, type WorkSort, type WorkSortKey } from "./workSort";

const MENU_KEYS: ReadonlyArray<WorkSortKey> = [
  "number",
  "title",
  "project",
  "state",
  "area",
  "priority",
  "size",
  "updated",
];

/**
 * T3 Code's Sort button, beside Filters: it reaches every column, also those whose headings are
 * hidden. Picking the chosen sort again turns it round, as a second click on its heading does.
 */
export function WorkSortMenu({
  sort,
  onSort,
  showProject = false,
}: {
  readonly sort: WorkSort;
  readonly onSort: (key: WorkSortKey) => void;
  /** Whether the list holds several Projects, so sorting by Project means something. */
  readonly showProject?: boolean;
}) {
  const gt = useGT();
  const named: Record<WorkSortKey, readonly [first: string, reversed: string]> = {
    number: [gt`ID, lowest first`, gt`ID, highest first`],
    title: [gt`Title, A to Z`, gt`Title, Z to A`],
    project: [gt`Project, A to Z`, gt`Project, Z to A`],
    state: [gt`State, open first`, gt`State, closed first`],
    area: [gt`Area, A to Z`, gt`Area, Z to A`],
    priority: [gt`Priority, urgent first`, gt`Priority, low first`],
    size: [gt`Size, smallest first`, gt`Size, largest first`],
    updated: [gt`Updated, newest first`, gt`Updated, oldest first`],
  };
  // A link can sort by Project with one Project listed; it stays listed while chosen.
  const keys = MENU_KEYS.filter((key) => key !== "project" || showProject || sort.key === key);
  const options = keys.map((key) => {
    const shown = key === sort.key ? sort : nextWorkSort(sort, key);
    return {
      value: key,
      label: named[key][shown.reversed ? 1 : 0],
      Icon: workSortDescending(shown) ? ArrowDownWideNarrowIcon : ArrowUpNarrowWideIcon,
    };
  });
  return (
    <PullRequestCompactFilterMenu
      label={gt`Sort work items`}
      triggerIcon={<ArrowDownUpIcon aria-hidden className="size-4" />}
      triggerLabel={named[sort.key][sort.reversed ? 1 : 0]}
      outlined
      value={sort.key}
      options={options}
      onChange={onSort}
    />
  );
}
