import { useSyncExternalStore } from "react";

import { PRODUCTS, type ProductEntry, type ProjectEntry } from "./data";

/**
 * Prototype stand-in for Moorage Next keeping Products and Projects itself: edits and new
 * Projects are kept in this browser, starting from the sample list.
 */
const KEY = "moorage:products:v3";
const LAST_PROJECT = "moorage:last-project";
/** The scope over every Project, in the place a Project's slug takes. */
export const ALL_SCOPE = "all";
const listeners = new Set<() => void>();

function load(): ReadonlyArray<ProductEntry> {
  try {
    const saved = globalThis.localStorage?.getItem(KEY);
    if (saved) return JSON.parse(saved) as ProductEntry[];
  } catch {
    // A broken copy starts again from the sample list.
  }
  return PRODUCTS;
}

let products = load();

function commit(next: ReadonlyArray<ProductEntry>) {
  products = next;
  globalThis.localStorage?.setItem(KEY, JSON.stringify(next));
  for (const listener of listeners) listener();
}

export function useProducts(): ReadonlyArray<ProductEntry> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => products,
    () => products,
  );
}

export function allProjects(): ReadonlyArray<ProjectEntry> {
  return products.flatMap((product) => product.projects);
}

export function findProject(slug: string): ProjectEntry | undefined {
  return allProjects().find((project) => project.slug === slug);
}

export function monogramOf(name: string): string {
  const words = name.trim().split(/\s+/);
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : name.slice(0, 2);
  return letters.toUpperCase();
}

type ProjectFields = Partial<
  Pick<ProjectEntry, "name" | "repository" | "branch" | "setup" | "checks">
>;

export function updateProject(slug: string, patch: ProjectFields) {
  commit(
    products.map((product) => ({
      ...product,
      projects: product.projects.map((project) =>
        project.slug === slug
          ? {
              ...project,
              ...patch,
              ...(patch.name ? { monogram: monogramOf(patch.name) } : {}),
            }
          : project,
      ),
    })),
  );
}

export function updateProduct(
  slug: string,
  patch: { name?: string; areas?: ReadonlyArray<string> },
) {
  commit(
    products.map((product) =>
      product.slug === slug
        ? {
            ...product,
            ...patch,
            projects: product.projects.map((project) =>
              patch.name ? { ...project, product: patch.name } : project,
            ),
          }
        : product,
    ),
  );
}

export function addProject(input: { product: string; repository: string }): ProjectEntry {
  const repoName =
    input.repository
      .replace(/\.git$/, "")
      .split("/")
      .pop() || "project";
  const name = repoName.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  let slug = repoName.toLowerCase();
  while (slug === ALL_SCOPE || findProject(slug)) slug = `${slug}-2`;
  const project: ProjectEntry = {
    slug,
    name,
    monogram: monogramOf(name),
    product: input.product,
    repository: input.repository.replace(/^https?:\/\//, ""),
    branch: "main",
    setup: "",
    checks: "",
    matches: [repoName.toLowerCase()],
    items: [],
    milestones: [],
  };
  commit(
    products.map((product) =>
      product.name === input.product
        ? { ...product, projects: [...product.projects, project] }
        : product,
    ),
  );
  return project;
}

/** Projects name their Product, so two can't share a name. */
export function productNameTaken(name: string): boolean {
  return products.some((product) => product.name.toLowerCase() === name.toLowerCase());
}

export function addProduct(name: string): ProductEntry {
  const base = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-");
  let slug = base;
  for (let n = 2; products.some((product) => product.slug === slug); n++) slug = `${base}-${n}`;
  const product: ProductEntry = { slug, name, areas: [], projects: [] };
  commit([...products, product]);
  return product;
}

export function lastProjectSlug(): string {
  const saved = globalThis.localStorage?.getItem(LAST_PROJECT);
  return saved && findProject(saved) ? saved : ALL_SCOPE;
}

const lastListeners = new Set<() => void>();

/** The app's current Project, for pages whose address doesn't name one (threads, Pull requests…). */
export function useLastProjectSlug(): string {
  return useSyncExternalStore(
    (listener) => {
      lastListeners.add(listener);
      return () => lastListeners.delete(listener);
    },
    lastProjectSlug,
    lastProjectSlug,
  );
}

export function rememberProject(slug: string) {
  if (globalThis.localStorage?.getItem(LAST_PROJECT) === slug) return;
  globalThis.localStorage?.setItem(LAST_PROJECT, slug);
  for (const listener of lastListeners) listener();
}
