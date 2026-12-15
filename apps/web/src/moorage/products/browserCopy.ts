import { SAMPLE_PRODUCTS } from "@t3tools/client-runtime/moorage-sample-work";

import type { ProductEntry } from "./data";
import { repositoryKey } from "./repository";

/** Where this browser kept Products before the server did. Read once, then removed. */
export const BROWSER_COPY_KEY = "moorage:products:v7";

interface OldProject {
  readonly slug: string;
  readonly name: string;
  readonly repository: string;
  readonly branch: string;
  readonly setup: string;
  readonly checks: string;
}

interface OldProduct {
  readonly slug: string;
  readonly name: string;
  readonly areas: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<OldProject>;
}

export function readBrowserCopy(): ReadonlyArray<OldProduct> | null {
  try {
    const saved = globalThis.localStorage?.getItem(BROWSER_COPY_KEY);
    const parsed: unknown = saved ? JSON.parse(saved) : null;
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<OldProduct>) : null;
  } catch {
    return null;
  }
}

const sameProject = (left: OldProject, right: OldProject) =>
  left.slug === right.slug &&
  left.name === right.name &&
  left.repository === right.repository &&
  left.branch === right.branch &&
  left.setup === right.setup &&
  left.checks === right.checks;

/** Exactly as the built-in sample list has it: nobody made or changed it in this browser. */
function isUntouchedSample(product: OldProduct): boolean {
  const sample = SAMPLE_PRODUCTS.find((entry) => entry.slug === product.slug);
  return (
    sample !== undefined &&
    sample.name === product.name &&
    sample.areas.join("\n") === product.areas.join("\n") &&
    sample.projects.length === product.projects.length &&
    sample.projects.every((project, index) => sameProject(project, product.projects[index]!))
  );
}

export interface CopyPlan {
  /** A Product to make, or one the server already has by that name to add to. */
  readonly products: ReadonlyArray<{
    readonly old: OldProduct;
    readonly existing: ProductEntry | undefined;
    readonly projects: ReadonlyArray<OldProject>;
  }>;
}

/** What the server does not have yet, leaving out what came only from the sample list. */
export function planCopy(
  old: ReadonlyArray<OldProduct>,
  server: ReadonlyArray<ProductEntry>,
): CopyPlan {
  const held = new Set(
    server.flatMap((product) =>
      product.projects.flatMap((project) => repositoryKey(project.repository) ?? []),
    ),
  );
  const products = old
    .filter((product) => !isUntouchedSample(product))
    .map((product) => ({
      old: product,
      existing: server.find((entry) => entry.name.toLowerCase() === product.name.toLowerCase()),
      projects: product.projects.filter((project) => {
        const key = repositoryKey(project.repository);
        return key !== null && !held.has(key);
      }),
    }))
    .filter(({ existing, projects }) => existing === undefined || projects.length > 0);
  return { products };
}
