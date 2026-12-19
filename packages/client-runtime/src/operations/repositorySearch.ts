import type { SourceControlRepositorySummary } from "@t3tools/contracts";
import { cloneUrlRepositoryPath, isScpLikeCloneUrl } from "@t3tools/shared/cloneUrl";
import {
  foldSearchQuery,
  rankSearchItems,
  scoreSearchTerms,
  type SearchRange,
} from "@t3tools/shared/paletteSearch";

const DIRECT_URL_SCHEME = /^(?:https?|ssh|git):\/\/[^\s/]+/i;
const DIRECT_REPOSITORY_PATH = /^[^\s/:]+(?:\/[^\s/:]+)+$/;
// SCP clone URLs either carry an explicit user (`git@host:owner/repo`) or a dotted/bracketed host
// (`github.com:owner/repo`, `[::1]:owner/repo`) followed by a `/`-delimited path, so search
// qualifiers like `org:acme`, `user:SHKinsem`, `is:private`, or `repo:owner/name` are never treated
// as clone URLs.
const STRICT_SCP_CLONE_URL =
  /^(?:[^@/\s]+@(\[[^\]@/\s]+\]|[^:/\s[\]]+)|(\[[^\]@/\s]+\]|[^:/\s[\]]+\.[^:/\s[\]]+)):(?!\/\/)([^\s]*\/[^\s]+)$/;

export interface RankedRepositoryMatch {
  readonly repository: SourceControlRepositorySummary;
  readonly nameRanges: ReadonlyArray<SearchRange>;
  readonly exact: boolean;
}

export interface RepositoryQueryTarget {
  readonly host: string | null;
  readonly path: string;
}

export function isRemoteCloneUrl(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return false;
  }
  if (DIRECT_URL_SCHEME.test(trimmed)) {
    return true;
  }
  return isScpLikeCloneUrl(trimmed) && STRICT_SCP_CLONE_URL.test(trimmed);
}

function extractCloneUrlHost(url: string): string | null {
  if (DIRECT_URL_SCHEME.test(url)) {
    const parsed = URL.parse(url);
    return parsed?.host ? parsed.host.toLowerCase() : null;
  }
  const scp = STRICT_SCP_CLONE_URL.exec(url);
  const rawHost = scp?.[1] ?? scp?.[2] ?? null;
  return rawHost ? rawHost.toLowerCase() : null;
}

function repositoryHost(repository: Pick<SourceControlRepositorySummary, "url">): string | null {
  const parsed = URL.parse(repository.url);
  return parsed?.host ? parsed.host.toLowerCase() : null;
}

/**
 * Extracts optional `host` and `owner/repo` (or nested `group/subgroup/repo`) from a direct path
 * or clone URL. Returns null for free-text keyword queries or search qualifiers.
 */
export function extractRepositoryTargetFromQuery(input: string): RepositoryQueryTarget | null {
  const trimmed = input.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return null;
  }
  if (isRemoteCloneUrl(trimmed)) {
    const withHost = cloneUrlRepositoryPath(trimmed);
    if (!withHost) return null;
    const firstSlash = withHost.indexOf("/");
    if (firstSlash < 0) return null;
    const repoPath = withHost.slice(firstSlash + 1).replace(/\/+$/, "");
    if (!repoPath.includes("/")) return null;
    return {
      host: extractCloneUrlHost(trimmed) ?? withHost.slice(0, firstSlash).toLowerCase(),
      path: repoPath,
    };
  }
  if (!DIRECT_REPOSITORY_PATH.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!DIRECT_REPOSITORY_PATH.test(normalized)) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.length >= 3 && segments[0]!.includes(".")) {
    return {
      host: segments[0]!.toLowerCase(),
      path: segments.slice(1).join("/"),
    };
  }
  return { host: null, path: normalized };
}

/**
 * Extracts `owner/repo` (or nested `group/subgroup/repo`) from a direct path or clone URL.
 * Returns null for free-text keyword queries such as `"plan puzzle"`.
 */
export function extractRepositoryPathFromQuery(input: string): string | null {
  return extractRepositoryTargetFromQuery(input)?.path ?? null;
}

/**
 * True when the user entered an explicit repository path (`owner/repo`) or a Git clone URL
 * that can be looked up or cloned directly even if it is not in the preloaded list.
 */
export function isDirectRepositoryQuery(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return false;
  }
  return isRemoteCloneUrl(trimmed) || extractRepositoryPathFromQuery(trimmed) !== null;
}

function mergeRanges(ranges: ReadonlyArray<SearchRange>): ReadonlyArray<SearchRange> {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((left, right) => left.start - right.start);
  const merged: SearchRange[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      merged[merged.length - 1] = {
        start: previous.start,
        end: Math.max(previous.end, range.end),
      };
    } else {
      merged.push(range);
    }
  }
  return merged;
}

function matchTokensBySubstring(
  nameWithOwner: string,
  description: string,
  tokens: ReadonlyArray<string>,
): { readonly quality: number; readonly ranges: ReadonlyArray<SearchRange> } | null {
  if (tokens.length === 0) return null;
  const lowerName = nameWithOwner.toLowerCase();
  const lowerDescription = description.toLowerCase();
  const ranges: SearchRange[] = [];
  let matchedInName = 0;

  for (const token of tokens) {
    const nameIndex = lowerName.indexOf(token);
    if (nameIndex !== -1) {
      matchedInName += 1;
      ranges.push({ start: nameIndex, end: nameIndex + token.length });
      continue;
    }
    if (lowerDescription.length > 0 && lowerDescription.includes(token)) {
      continue;
    }
    return null;
  }

  return {
    quality: matchedInName === tokens.length ? 0.25 : 0.15,
    ranges: mergeRanges(ranges),
  };
}

interface InternalRepositoryScore {
  readonly score: number;
  readonly quality: number;
  readonly strong: boolean;
  readonly nameRanges: ReadonlyArray<SearchRange>;
  readonly exact: boolean;
}

export function rankRepositories(
  repositories: ReadonlyArray<SourceControlRepositorySummary>,
  rawQuery: string,
): ReadonlyArray<RankedRepositoryMatch> {
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) {
    return repositories.map((repository) => ({
      repository,
      nameRanges: [],
      exact: false,
    }));
  }

  const extractedTarget = extractRepositoryTargetFromQuery(trimmed);
  const extractedPath = extractedTarget?.path ?? null;
  const queryHost = extractedTarget?.host ?? null;
  const normalizedQuery = foldSearchQuery(trimmed);
  const pathQuery = extractedPath ? foldSearchQuery(extractedPath) : "";
  const separatorFoldedQuery = foldSearchQuery(trimmed.replace(/[-_/.]+/g, " "));
  const fallbackTokens = (separatorFoldedQuery || normalizedQuery)
    .replaceAll('"', "")
    .split(" ")
    .filter((token) => token.length > 0);
  const exactFullTarget = (extractedPath ?? trimmed).toLowerCase();
  const exactNameTarget = trimmed.toLowerCase();

  if (normalizedQuery.length === 0 && pathQuery.length === 0 && separatorFoldedQuery.length === 0) {
    return [];
  }

  const ranked = rankSearchItems<SourceControlRepositorySummary, InternalRepositoryScore>(
    repositories,
    (repository, options) => {
      const repoHost = repositoryHost(repository);
      if (queryHost !== null && repoHost !== null && repoHost !== queryHost) {
        return null;
      }

      const nameWithOwner = repository.nameWithOwner;
      const lowerFullName = nameWithOwner.toLowerCase();
      const slashIndex = nameWithOwner.lastIndexOf("/");
      const repoName = slashIndex >= 0 ? nameWithOwner.slice(slashIndex + 1) : nameWithOwner;
      const description = repository.description?.trim() ?? "";
      const hostAllowsExact = queryHost === null || (repoHost !== null && repoHost === queryHost);

      if (hostAllowsExact && lowerFullName === exactFullTarget) {
        return {
          score: 2.0,
          quality: 2.0,
          strong: true,
          nameRanges: [{ start: 0, end: nameWithOwner.length }],
          exact: true,
        };
      }

      if (hostAllowsExact && repoName.toLowerCase() === exactNameTarget) {
        const start = slashIndex >= 0 ? slashIndex + 1 : 0;
        return {
          score: 1.8,
          quality: 1.8,
          strong: true,
          nameRanges: [{ start, end: nameWithOwner.length }],
          exact: true,
        };
      }

      const terms = description.length > 0 ? [nameWithOwner, description] : [nameWithOwner];
      const primaryMatch =
        (normalizedQuery.length > 0 ? scoreSearchTerms(normalizedQuery, terms, options) : null) ??
        (pathQuery.length > 0 && pathQuery !== normalizedQuery
          ? scoreSearchTerms(pathQuery, terms, options)
          : null) ??
        (separatorFoldedQuery.length > 0 && separatorFoldedQuery !== normalizedQuery
          ? scoreSearchTerms(separatorFoldedQuery, terms, options)
          : null);

      if (primaryMatch !== null) {
        const hitsRepoName =
          slashIndex >= 0 && primaryMatch.ranges.some((range) => range.end > slashIndex + 1);
        const bonus = hitsRepoName ? 0.05 : 0;
        return {
          score: primaryMatch.score + bonus,
          quality: primaryMatch.quality + bonus,
          strong: primaryMatch.strong,
          nameRanges: primaryMatch.ranges,
          exact: false,
        };
      }

      // Fall back to ordered/all-token substring matching (low quality, non-strong) so all-lowercase
      // compound names like `myplanpuzzle` still match `plan puzzle` while ranking strictly below
      // exact, word-start, camelCase, and separator matches.
      const substringMatch = matchTokensBySubstring(nameWithOwner, description, fallbackTokens);
      if (substringMatch === null) return null;
      return {
        score: substringMatch.quality,
        quality: substringMatch.quality,
        strong: false,
        nameRanges: substringMatch.ranges,
        exact: false,
      };
    },
  );

  return ranked.map(({ item, match }) => ({
    repository: item,
    nameRanges: match.nameRanges,
    exact: match.exact,
  }));
}

export function repositoryIdentityKey(
  repository: Pick<SourceControlRepositorySummary, "provider" | "nameWithOwner">,
): string {
  return `${repository.provider}:${repository.nameWithOwner.toLowerCase()}`;
}

export function deduplicateRepositories(
  existing: ReadonlyArray<SourceControlRepositorySummary>,
  incoming: ReadonlyArray<SourceControlRepositorySummary>,
): ReadonlyArray<SourceControlRepositorySummary> {
  const seen = new Set(existing.map(repositoryIdentityKey));
  const unique: SourceControlRepositorySummary[] = [];
  for (const repo of incoming) {
    const key = repositoryIdentityKey(repo);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(repo);
  }
  return unique;
}

/**
 * Ranks and highlights remote search results without dropping repositories that matched
 * server-side fields (such as topics or README) not present in the local summary.
 */
export function rankRemoteSearchRepositories(
  repositories: ReadonlyArray<SourceControlRepositorySummary>,
  rawQuery: string,
): ReadonlyArray<RankedRepositoryMatch> {
  const ranked = rankRepositories(repositories, rawQuery);
  if (ranked.length === repositories.length) return ranked;
  const rankedKeys = new Set(ranked.map((entry) => repositoryIdentityKey(entry.repository)));
  const remaining: RankedRepositoryMatch[] = [];
  for (const repository of repositories) {
    if (rankedKeys.has(repositoryIdentityKey(repository))) continue;
    remaining.push({ repository, nameRanges: [], exact: false });
  }
  return [...ranked, ...remaining];
}
