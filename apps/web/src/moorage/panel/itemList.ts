/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { createContext } from "react";
import { create } from "zustand";

import type { ProductEntry } from "../products/data";
import { workOf, type WorkRowView } from "../products/model";

/** The list a page shows beside its panel, in its order and with its filters: the arrows follow it. */
export const ItemListContext = createContext<ReadonlyArray<WorkRowView> | null>(null);

export const WORK_LIST_FILTERS = [
  { key: "open", label: "Open" },
  { key: "accepted", label: "Ready" },
  { key: "in_progress", label: "In progress" },
  { key: "proposed", label: "Proposed" },
] as const;

export interface WorkListChoice {
  readonly slug: string;
  readonly filter: (typeof WORK_LIST_FILTERS)[number]["key"];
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
  const { rows } = workOf(project ? [project] : []);
  return { project, rows: rows.filter((row) => filter === "open" || row.state === filter) };
}
