import type { RepositoryIdentity, SourceControlProviderKind } from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";

import { PRODUCTS } from "./moorageSampleWork.ts";
import { sourceControlClients } from "./sourceControlClients.ts";

/** Azure DevOps and Bitbucket answer on more than one host, so a key is compared in one spelling. */
export function oneRepositorySpelling(key: string): string {
  return sourceControlClients.canonicalRepositoryKey(key.toLowerCase());
}

/** A web or Git address for what a person typed: they may leave out `https://`. */
function remoteOf(written: string): string {
  const text = written.trim();
  const named = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^[^/\s]+:(?!\d+\/)/.test(text);
  return named ? text : `https://${text}`;
}

/**
 * `github.com/owner/name` for any way of writing a repository (https, ssh, `.git`, capitals), the
 * same key T3 Code's server gives a checkout. Null for text that names no repository.
 */
export function repositoryKey(written: string): string | null {
  const remote = remoteOf(written);
  return parseGitRemoteRepository(remote) === null
    ? null
    : oneRepositorySpelling(sourceControlClients.repositoryKeyFromRemote(remote));
}

/** One repository the pull request and issue lists read, whichever folders hold it. */
export interface RepositoryChoice {
  readonly key: string;
  readonly host: string;
  /** `owner/name`. */
  readonly name: string;
  readonly provider: SourceControlProviderKind | undefined;
  /** The forks of it checked out here, by name. Empty for every other repository. */
  readonly forks: ReadonlyArray<string>;
  /** Whether the lists read it until a person says otherwise. */
  readonly shownByDefault: boolean;
}

interface Folder {
  readonly isScratch?: boolean | undefined;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
}

const nameOf = (repository: { readonly canonicalKey: string; readonly displayName?: string }) =>
  repository.displayName ?? repository.canonicalKey.split("/").slice(1).join("/");

/**
 * The repositories of these folders, by name. A fork's checkout holds two, its own and the one it
 * was forked from, whose work would drown the fork's: that one starts out hidden, unless it is also
 * checked out on its own or is one of `ownRepositories`.
 */
export function repositoryChoices(
  folders: ReadonlyArray<Folder>,
  ownRepositories: ReadonlyArray<string>,
): ReadonlyArray<RepositoryChoice> {
  const found = new Map<
    string,
    Omit<RepositoryChoice, "forks" | "shownByDefault"> & { forks: Set<string>; own: boolean }
  >();
  const add = (
    identity: RepositoryIdentity,
    repository: { readonly canonicalKey: string; readonly displayName?: string },
    forkedAs: string | null,
  ) => {
    const key = oneRepositorySpelling(repository.canonicalKey);
    const entry = found.get(key) ?? {
      key,
      host: key.slice(0, key.indexOf("/")),
      name: nameOf(repository),
      provider: identity.provider,
      forks: new Set<string>(),
      own: ownRepositories.includes(key),
    };
    if (forkedAs === null) entry.own = true;
    else entry.forks.add(forkedAs);
    found.set(key, entry);
  };
  for (const { isScratch, repositoryIdentity: identity } of folders) {
    if (isScratch || !identity) continue;
    const { origin } = identity;
    // A fork on another host than its original is not read, so the original is all there is to show.
    const forked =
      origin?.remoteUrl !== undefined &&
      origin.canonicalKey.split("/")[0] === identity.canonicalKey.split("/")[0] &&
      oneRepositorySpelling(origin.canonicalKey) !== oneRepositorySpelling(identity.canonicalKey);
    if (forked) add(identity, origin, null);
    add(identity, identity, forked ? nameOf(origin) : null);
  }
  const choices = [...found.values()].map(({ forks, own, ...choice }) => ({
    ...choice,
    forks: [...forks].sort(),
    shownByDefault: own,
  }));
  return choices.sort((left, right) => left.name.localeCompare(right.name));
}

/** The keys a list leaves out. What a person chose, by key, wins over the default. */
export function hiddenRepositories(
  choices: ReadonlyArray<RepositoryChoice>,
  chosen: Readonly<Record<string, boolean>> = {},
): ReadonlyArray<string> {
  return choices
    .filter((choice) => !(chosen[choice.key] ?? choice.shownByDefault))
    .map((choice) => choice.key);
}

/** The part of a list request that leaves them out. */
export function withoutRepositories(hidden: ReadonlyArray<string>) {
  return hidden.length === 0 ? {} : { excludeRepositories: hidden.slice(0, 1_000) };
}

/** The same part for the phone apps, which have no list to choose from yet: the defaults alone. */
export function withoutForkOriginals(folders: ReadonlyArray<Folder>) {
  const own = PRODUCTS.flatMap((product) =>
    product.projects.flatMap((project) => repositoryKey(project.repository) ?? []),
  );
  return withoutRepositories(hiddenRepositories(repositoryChoices(folders, own)));
}
