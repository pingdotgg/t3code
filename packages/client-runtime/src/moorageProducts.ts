import type { EnvironmentId, MoorageProduct } from "@t3tools/contracts";

import { repositoryKey } from "./moorageRepositories.ts";
import {
  type ProductEntry,
  type ProjectEntry,
  SAMPLE_PRODUCTS,
  type SampleProduct,
} from "./moorageSampleWork.ts";

export function monogramOf(name: string): string {
  const words = name.trim().split(/\s+/);
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : name.slice(0, 2);
  return letters.toUpperCase();
}

const sampleProjects = SAMPLE_PRODUCTS.flatMap((product) =>
  product.projects.map((project) => ({ product, project, key: repositoryKey(project.repository) })),
);

const sampleOf = (repository: string) => {
  const key = repositoryKey(repository);
  return key === null ? undefined : sampleProjects.find((sample) => sample.key === key);
};

/**
 * The server's Products as the app shows them. Only a dev version (`exampleWork`) gives a Project
 * the made-up Work of the sample Project with the same repository, and a Product the Goals of the
 * sample Products its Projects come from. Everywhere else Work, Milestones and Goals are empty.
 */
export function productEntriesOf(
  products: ReadonlyArray<MoorageProduct>,
  exampleWork: boolean,
): ReadonlyArray<ProductEntry> {
  return products.map((product) => {
    const samples = new Set<SampleProduct>();
    const projects = product.projects.map((project): ProjectEntry => {
      const sample = exampleWork ? sampleOf(project.repository) : undefined;
      if (sample) samples.add(sample.product);
      return {
        slug: project.slug,
        name: project.name,
        monogram: monogramOf(project.name),
        product: product.name,
        repository: project.repository,
        branch: project.branch,
        setup: project.setup,
        checks: project.checks,
        items: sample?.project.items ?? [],
        milestones: sample?.project.milestones ?? [],
        revision: project.revision,
      };
    });
    return {
      slug: product.slug,
      name: product.name,
      areas: product.areas,
      projects,
      goals: [...samples].flatMap((sample) => sample.goals),
      revision: product.revision,
    };
  });
}

/** A server the app is connected to, and whether it keeps Products: null until it has said. */
export interface ProductsServer {
  readonly id: EnvironmentId;
  readonly keepsProducts: boolean | null;
}

/**
 * The one server whose Products every page shows: the primary one when it keeps them, else the
 * one used before while it is still in the app, else the first that keeps them. It never moves to
 * another server because the chosen one is away. `waiting` is true while a server that could
 * decide it has not said yet.
 */
export function chooseProductsHome(
  servers: ReadonlyArray<ProductsServer>,
  primary: EnvironmentId | null,
  remembered: EnvironmentId | null,
): { readonly home: EnvironmentId | null; readonly waiting: boolean } {
  const keeps = (id: EnvironmentId | null) =>
    servers.find((server) => server.id === id)?.keepsProducts;
  if (primary !== null) {
    const primaryKeeps = keeps(primary);
    if (primaryKeeps === true) return { home: primary, waiting: false };
    if (primaryKeeps === null) return { home: null, waiting: true };
  }
  const rememberedKeeps = keeps(remembered);
  if (remembered !== null && rememberedKeeps !== undefined && rememberedKeeps !== false)
    return { home: remembered, waiting: false };
  const first = servers.find((server) => server.keepsProducts === true);
  return {
    home: first?.id ?? null,
    waiting: first === undefined && servers.some((server) => server.keepsProducts === null),
  };
}
