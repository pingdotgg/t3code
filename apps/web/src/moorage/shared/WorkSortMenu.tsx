import { useGT } from "gt-react";
import { ArrowDownUpIcon, ArrowDownWideNarrowIcon, ArrowUpNarrowWideIcon } from "lucide-react";

import { PullRequestCompactFilterMenu } from "~/components/pullRequest/PullRequestCompactFilterMenu";
import { nextWorkSort, workSortDescending, type WorkSort, type WorkSortKey } from "./workSort";

const MENU_KEYS = [
  "number",
  "title",
  "state",
  "area",
  "priority",
  "size",
  "updated",
] as const satisfies ReadonlyArray<WorkSortKey>;

/**
 * T3 Code's Sort button for where the column headings are hidden. Picking the chosen sort again
 * turns it round, as a second click on its heading does.
 */
export function WorkSortMenu({
  sort,
  onSort,
}: {
  readonly sort: WorkSort;
  readonly onSort: (key: WorkSortKey) => void;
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
  // A link can sort by a column the menu leaves out; it is listed while chosen.
  const keys = MENU_KEYS.some((key) => key === sort.key) ? MENU_KEYS : [...MENU_KEYS, sort.key];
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
