import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import type { ProductEntry } from "../products/data";
import { workOf } from "../products/model";
import { filterWork, type WorkFilter } from "../shared/workFilter";

export interface WorkListChoice {
  readonly slug: string;
  readonly filter: WorkFilter;
}

/** What each thread's Work list shows. Its tab unmounts behind an item, whose arrows still follow it. */
const useWorkListChoices = create<Readonly<Record<string, WorkListChoice>>>(() => ({}));

export function useWorkListChoice(threadRef: ScopedThreadRef, slug: string) {
  const key = scopedThreadKey(threadRef);
  const choice = useWorkListChoices((choices) => choices[key]) ?? { slug, filter: "open" };
  return [
    choice,
    (next: Partial<WorkListChoice>) =>
      useWorkListChoices.setState({ [key]: { ...choice, ...next } }),
  ] as const;
}

export function workListOf(
  products: ReadonlyArray<ProductEntry>,
  { slug, filter }: WorkListChoice,
) {
  const projects = products.flatMap((product) => product.projects);
  // The chosen Project can have been removed since.
  const project = projects.find((entry) => entry.slug === slug) ?? projects[0];
  const { allRows: all } = workOf(project ? [project] : []);
  return { project, all, rows: filterWork(all, filter) };
}
