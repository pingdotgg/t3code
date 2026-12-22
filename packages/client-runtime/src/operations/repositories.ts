import type {
  ExecutionEnvironmentDescriptor,
  SourceControlListedRepository,
} from "@t3tools/contracts";
import { cloneUrlRepositoryPath } from "@t3tools/shared/cloneUrl";

import { normalizePastedCloneUrl } from "./projects.ts";

type EnvironmentConfig =
  | { readonly environment: Pick<ExecutionEnvironmentDescriptor, "capabilities"> }
  | null
  | undefined;

/**
 * Its threads run on machines it starts itself, so there is no disk to browse and a new project
 * is always a repository on GitHub.
 */
export const isCloudEnvironment = (config: EnvironmentConfig): boolean =>
  config?.environment.capabilities.cloudThreads === true;

export const listsRepositories = (config: EnvironmentConfig): boolean =>
  config?.environment.capabilities.repositoryList === true;

export type TypedRepository =
  | { readonly kind: "github"; readonly nameWithOwner: string }
  | { readonly kind: "url"; readonly label: string; readonly remoteUrl: string };

/** The repository that `owner/name`, a clone URL or a page on its host names, if it is complete. */
export function typedRepository(input: string): TypedRepository | null {
  const remoteUrl = normalizePastedCloneUrl(input);
  const label = cloneUrlRepositoryPath(remoteUrl);
  if (label === null) return null;
  const [host, ...segments] = label.split("/");
  if (segments.length < 2) return null;
  return host === "github.com" && segments.length === 2
    ? { kind: "github", nameWithOwner: segments.join("/") }
    : { kind: "url", label, remoteUrl };
}

/** Repositories containing every typed word: matches in the name first, else in the given order. */
export function filterRepositories(
  repositories: ReadonlyArray<SourceControlListedRepository>,
  query: string,
): ReadonlyArray<SourceControlListedRepository> {
  const typed = typedRepository(query);
  const words = (typed?.kind === "github" ? typed.nameWithOwner : query)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return repositories;
  const byName: SourceControlListedRepository[] = [];
  const byDescription: SourceControlListedRepository[] = [];
  for (const repository of repositories) {
    const name = repository.nameWithOwner.toLowerCase();
    const text = `${name} ${repository.description?.toLowerCase() ?? ""}`;
    if (words.every((word) => name.includes(word))) byName.push(repository);
    else if (words.every((word) => text.includes(word))) byDescription.push(repository);
  }
  return [...byName, ...byDescription];
}

/** The name GitHub gives a repository created from typed text; "" while nothing in it counts. */
export function newRepositoryName(input: string): string {
  const name = input
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .trim()
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return /^\.*$/.test(name) ? "" : name;
}
