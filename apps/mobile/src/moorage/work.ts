import { useAtom } from "@effect/atom-react";
import {
  ALL_SCOPE,
  findWorkScope,
  type ProductEntry,
  type ProjectEntry,
  type WorkRow,
} from "@t3tools/client-runtime/moorage-sample-work";
import { Atom } from "effect/reactivity";

const allProjects = (products: ReadonlyArray<ProductEntry>) =>
  products.flatMap((product) => product.projects);

export const findProject = (
  products: ReadonlyArray<ProductEntry>,
  slug: string,
): ProjectEntry | undefined => allProjects(products).find((project) => project.slug === slug);

/** Work with the Project each row and Milestone belongs to: one Project's, a Product's, or all of it. */
export function workInScope(products: ReadonlyArray<ProductEntry>, slug: string) {
  const scoped = findWorkScope(products, slug)?.projects ?? allProjects(products);
  return {
    rows: scoped
      .flatMap((project) => project.items.map((row) => ({ project, row })))
      .sort((left, right) => left.row.hoursAgo - right.row.hoursAgo),
    milestones: scoped.flatMap((project) =>
      project.milestones.map((milestone) => ({
        project,
        milestone,
        members: project.items.filter((row) => milestone.numbers.includes(row.number)),
      })),
    ),
  };
}

export const STATE_COLOR: Record<WorkRow["state"], string> = {
  proposed: "#9ca3af",
  accepted: "#3b82f6",
  in_progress: "#f59e0b",
  landed: "#8b5cf6",
  on_dev: "#8b5cf6",
  released: "#8b5cf6",
  done: "#10b981",
  rejected: "#9ca3af",
};

export type WorkView = "items" | "milestones";

const scopeAtom = Atom.make<{ readonly slug: string; readonly view: WorkView }>({
  slug: ALL_SCOPE,
  view: "items",
}).pipe(Atom.keepAlive);

/** The scope and view the Work tab shows, kept while other tabs are open. */
export function useWorkScope() {
  return useAtom(scopeAtom);
}
