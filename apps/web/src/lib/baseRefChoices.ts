import type { VcsRef } from "@t3tools/contracts";

export interface BaseRefChoice {
  readonly id: string;
  readonly label: string;
  readonly local: VcsRef | null;
  readonly remote: VcsRef | null;
}

export function localComparisonRef(name: string) {
  // The server resolves slash-containing short names as remote refs first.
  return name.includes("/") ? `refs/heads/${name}` : name;
}

export function remoteComparisonRef(name: string) {
  return name.includes("/") && !name.startsWith("refs/") ? name : `refs/remotes/${name}`;
}

export function selectedBaseRefItem(
  selectedBaseRef: string | null,
  resolvedBaseRef: string | undefined,
): string | null {
  if (resolvedBaseRef?.startsWith("refs/heads/")) {
    return localComparisonRef(resolvedBaseRef.slice("refs/heads/".length));
  }
  if (resolvedBaseRef?.startsWith("refs/remotes/")) {
    return remoteComparisonRef(resolvedBaseRef.slice("refs/remotes/".length));
  }
  return selectedBaseRef;
}

export function baseRefChoiceValue(choice: BaseRefChoice, selectedItem: string | null): string {
  const remoteRef = choice.remote ? remoteComparisonRef(choice.remote.name) : undefined;
  if (remoteRef !== undefined && selectedItem === remoteRef) return remoteRef;
  return choice.local ? localComparisonRef(choice.local.name) : (remoteRef ?? choice.id);
}

// Keeps `refs/heads/` only where a loaded remote ref shares the short name, to tell the two apart.
export function comparisonRefLabel(ref: string, remoteRefNames: ReadonlySet<string>): string {
  if (ref.startsWith("refs/remotes/")) return ref.slice("refs/remotes/".length);
  const localName = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
  return localName !== null && !remoteRefNames.has(localName) ? localName : ref;
}

function remoteBranchName(ref: VcsRef): string | null {
  if (ref.remoteName && ref.name.startsWith(`${ref.remoteName}/`)) {
    return ref.name.slice(ref.remoteName.length + 1);
  }
  return null;
}

export function buildBaseRefChoices(
  localRefs: ReadonlyArray<VcsRef>,
  remoteRefs: ReadonlyArray<VcsRef>,
): ReadonlyArray<BaseRefChoice> {
  const unusedRemoteRefs = new Set(remoteRefs);
  const pairedChoices = localRefs.map((local) => {
    const matches = remoteRefs.filter(
      (remote) => unusedRemoteRefs.has(remote) && remoteBranchName(remote) === local.name,
    );
    const remote =
      matches.find((candidate) => candidate.remoteName === "origin") ?? matches[0] ?? null;
    if (remote) unusedRemoteRefs.delete(remote);
    return {
      id: `local:${local.name}`,
      label: local.name,
      local,
      remote,
    };
  });

  const remoteOnlyChoices = remoteRefs
    .filter((remote) => unusedRemoteRefs.has(remote))
    .map((remote) => ({
      id: `remote:${remote.name}`,
      label: remote.name,
      local: null,
      remote,
    }));

  return [...pairedChoices, ...remoteOnlyChoices];
}

export function filterBaseRefChoices(
  choices: ReadonlyArray<BaseRefChoice>,
  query: string,
): ReadonlyArray<BaseRefChoice> {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (normalizedQuery.length === 0) return choices;
  return choices.filter(
    (choice) =>
      choice.label.toLocaleLowerCase().includes(normalizedQuery) ||
      choice.local?.name.toLocaleLowerCase().includes(normalizedQuery) === true ||
      choice.remote?.name.toLocaleLowerCase().includes(normalizedQuery) === true,
  );
}
