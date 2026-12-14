import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { useSyncExternalStore } from "react";

import { useRightPanelStore } from "~/rightPanelStore";
import {
  ALL_SCOPE,
  findWorkScope,
  PRODUCTS,
  type ProductEntry,
  type ProjectEntry,
  type WorkScope,
} from "./data";
import { repositoryLabel } from "./repository";

/**
 * Prototype stand-in for Moorage Next keeping Products and Projects itself: edits and new
 * Projects are kept in this browser, starting from the sample list.
 */
const KEY = "moorage:products:v3";
const LAST_PROJECT = "moorage:last-project";
const listeners = new Set<() => void>();

/** Work can't be edited yet, so a saved copy of a sample Project takes today's sample Work. */
function withCurrentSamples(saved: ReadonlyArray<ProductEntry>): ReadonlyArray<ProductEntry> {
  const samples = PRODUCTS.flatMap((product) => product.projects);
  return saved.map((product) => ({
    ...product,
    projects: product.projects.map((project) => {
      const sample = samples.find((entry) => entry.slug === project.slug);
      return sample && project.items.length > 0
        ? { ...project, items: sample.items, milestones: sample.milestones }
        : project;
    }),
  }));
}

function load(): ReadonlyArray<ProductEntry> {
  try {
    const saved = globalThis.localStorage?.getItem(KEY);
    if (saved) return withCurrentSamples(JSON.parse(saved) as ProductEntry[]);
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

function allProjects(): ReadonlyArray<ProjectEntry> {
  return products.flatMap((product) => product.projects);
}

function findProject(slug: string): ProjectEntry | undefined {
  return allProjects().find((project) => project.slug === slug);
}

/** The Project as it is now; `findProject` in render would keep the one it found first. */
export function useProject(slug: string): ProjectEntry | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => findProject(slug),
    () => findProject(slug),
  );
}

/** All, a Product or a Project, as its slug names it now. */
export function findScope(slug: string): WorkScope | undefined {
  return findWorkScope(products, slug);
}

export function useScope(slug: string): WorkScope | undefined {
  return findWorkScope(useProducts(), slug);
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
  const repository = repositoryLabel(input.repository);
  const repoName = repository.split("/").pop() || "project";
  const name = repoName.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  let slug = repoName.toLowerCase();
  while (slug === ALL_SCOPE || findProject(slug)) slug = `${slug}-2`;
  const project: ProjectEntry = {
    slug,
    name,
    monogram: monogramOf(name),
    product: input.product,
    repository,
    branch: "main",
    setup: "",
    checks: "",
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

/** Closes the Work items, lists and Milestones of removed Projects, wherever they were docked. */
function closeTabsOf(slugs: ReadonlySet<string>) {
  const store = useRightPanelStore.getState();
  for (const [threadKey, panel] of Object.entries(store.byThreadKey)) {
    const ref = parseScopedThreadKey(threadKey);
    const ids = panel.surfaces
      .filter((surface) => surface.kind === "moorage" && slugs.has(surface.key.split(":")[0]!))
      .map((surface) => surface.id);
    if (ref !== null && ids.length > 0) store.closeSurfaces(ref, ids);
  }
}

function forget(removed: ReadonlyArray<ProjectEntry>, next: ReadonlyArray<ProductEntry>) {
  const slugs = new Set(removed.map((project) => project.slug));
  commit(next);
  // Adding the same repository again must not bring its scope back by itself.
  rememberScope(lastScopeSlug());
  closeTabsOf(slugs);
}

/** Takes a Project off the list. Its repository, checkouts and threads are not touched. */
export function removeProject(slug: string) {
  forget(
    allProjects().filter((project) => project.slug === slug),
    products.map((product) => ({
      ...product,
      projects: product.projects.filter((project) => project.slug !== slug),
    })),
  );
}

/** Takes a Product and its Projects off the list. */
export function removeProduct(slug: string) {
  forget(
    products.filter((product) => product.slug === slug).flatMap((product) => product.projects),
    products.filter((product) => product.slug !== slug),
  );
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

export function lastScopeSlug(): string {
  const saved = globalThis.localStorage?.getItem(LAST_PROJECT);
  return saved && findScope(saved) ? saved : ALL_SCOPE;
}

const lastListeners = new Set<() => void>();

/** Runs `listener` when the scope or the Projects change. */
export function subscribeScope(listener: () => void): () => void {
  lastListeners.add(listener);
  listeners.add(listener);
  return () => {
    lastListeners.delete(listener);
    listeners.delete(listener);
  };
}

/** The app's current scope, for pages whose address doesn't name one (threads, Pull requests…). */
export function useLastScopeSlug(): string {
  return useSyncExternalStore(
    (listener) => {
      lastListeners.add(listener);
      return () => lastListeners.delete(listener);
    },
    lastScopeSlug,
    lastScopeSlug,
  );
}

export function rememberScope(slug: string) {
  if (globalThis.localStorage?.getItem(LAST_PROJECT) === slug) return;
  globalThis.localStorage?.setItem(LAST_PROJECT, slug);
  for (const listener of lastListeners) listener();
}
