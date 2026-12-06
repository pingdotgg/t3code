import type {
  OrchestrationV2AppThread,
  ThreadIssueLink,
  ThreadLinkedPullRequest,
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

import type { SourceControlDefinitionRegistry } from "./definition.ts";

type ThreadPullRequestKeySource = ThreadPullRequestKey & {
  readonly authority?: string;
  readonly url?: string;
};

function isOpen(link: ThreadPullRequestLink): boolean {
  return link.snapshot === null || link.snapshot.state === "open";
}

const UNDATED_PULL_REQUEST_UPDATED_AT = "1970-01-01T00:00:00.000Z";

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function latestUpdatedAt(link: ThreadPullRequestLink): number {
  return parseTimestampMs(link.snapshot?.updatedAt ?? link.linkedAt);
}

export type LinkedPullRequestStateFilter = "all" | "open" | "draft" | "merged" | "closed";

export type LinkedPullRequestSort = "updated" | "linked" | "oldest" | "repository" | "state";

export interface LinkedPullRequestStatusOverride {
  readonly state: NonNullable<ThreadPullRequestLink["snapshot"]>["state"];
  readonly isDraft?: boolean | undefined;
  readonly title?: string | undefined;
  readonly headBranch?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly updatedAt?: string | null | undefined;
  readonly author?: NonNullable<ThreadPullRequestLink["snapshot"]>["author"];
}

export interface LinkedPullRequestRepositoryOption {
  readonly key: string;
  readonly host: string;
  readonly repository: string;
  readonly label: string;
  readonly count: number;
}

export interface LinkedPullRequestListOptions {
  readonly query?: string;
  readonly state?: LinkedPullRequestStateFilter;
  readonly repository?: string | null;
  readonly sort?: LinkedPullRequestSort;
  readonly openFirst?: boolean;
  readonly getStatus?: (
    link: ThreadPullRequestLink,
  ) => LinkedPullRequestStatusOverride | null | undefined;
}

function searchTokens(query: string | undefined): ReadonlyArray<string> {
  const trimmed = query?.trim().toLowerCase() ?? "";
  return trimmed.length === 0 ? [] : trimmed.split(/\s+/);
}

function resolvedLinkView(
  link: ThreadPullRequestLink,
  getStatus?: (link: ThreadPullRequestLink) => LinkedPullRequestStatusOverride | null | undefined,
) {
  const override = getStatus?.(link) ?? null;
  const snapshot = link.snapshot;
  const state = override?.state ?? snapshot?.state ?? "open";
  const isDraft = override?.isDraft ?? snapshot?.isDraft ?? false;
  const title = override?.title ?? snapshot?.title ?? "";
  const headBranch = override?.headBranch ?? snapshot?.headBranch ?? "";
  const baseBranch = override?.baseBranch ?? snapshot?.baseBranch ?? "";
  const author = override?.author !== undefined ? override.author : snapshot?.author;
  const updatedAt =
    override?.updatedAt !== undefined && override.updatedAt !== UNDATED_PULL_REQUEST_UPDATED_AT
      ? override.updatedAt
      : snapshot?.updatedAt;
  return {
    state,
    isDraft,
    title,
    headBranch,
    baseBranch,
    author,
    updatedAtMs: parseTimestampMs(updatedAt ?? link.linkedAt),
  };
}

function matchesStateFilter(
  state: NonNullable<ThreadPullRequestLink["snapshot"]>["state"],
  isDraft: boolean,
  filter: LinkedPullRequestStateFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "open":
      return state === "open";
    case "draft":
      return state === "open" && isDraft;
    case "merged":
      return state === "merged";
    case "closed":
      return state === "closed";
  }
}

function stateSortRank(
  state: NonNullable<ThreadPullRequestLink["snapshot"]>["state"],
  isDraft: boolean,
): number {
  if (state === "open") return isDraft ? 1 : 0;
  if (state === "merged") return 2;
  return 3;
}

function matchesPullRequestTokens(
  link: ThreadPullRequestLink,
  view: ReturnType<typeof resolvedLinkView>,
  tokens: ReadonlyArray<string>,
): boolean {
  if (tokens.length === 0) return true;
  const fields = [
    `#${link.number}`,
    `${link.repository}#${link.number}`,
    link.host,
    link.url,
    view.title,
    view.headBranch,
    view.baseBranch,
    view.author ? `@${view.author.login}` : "",
    view.author?.name ?? "",
  ]
    .filter((field) => field.length > 0)
    .map((field) => field.toLowerCase());
  return tokens.every((token) => fields.some((field) => field.includes(token)));
}

export function filterLinkedIssues(
  issues: ReadonlyArray<ThreadIssueLink>,
  options: {
    readonly query?: string;
    readonly state?: LinkedPullRequestStateFilter;
    readonly repository?: string | null;
  } = {},
): ReadonlyArray<ThreadIssueLink> {
  if (issues.length === 0) return issues;
  const state = options.state ?? "all";
  if (state !== "all") return [];
  const repository = options.repository?.trim().toLowerCase() || null;
  const tokens = searchTokens(options.query);
  if (repository === null && tokens.length === 0) return issues;
  return issues.filter((issue) => {
    if (repository !== null) {
      const issueRepoKey = `${issue.host.trim().toLowerCase()}/${issue.scope.trim().toLowerCase()}`;
      if (issueRepoKey !== repository) return false;
    }
    if (tokens.length === 0) return true;
    const fields = [
      issue.displayKey,
      issue.key,
      issue.title,
      issue.scope,
      issue.host,
      issue.tracker,
      issue.url,
    ]
      .filter((field) => field.length > 0)
      .map((field) => field.toLowerCase());
    return tokens.every((token) => fields.some((field) => field.includes(token)));
  });
}

/** A PR that landed on a branch before the PR from that branch was linked is not a layer on it. */
function landedBeforeLinked(link: ThreadPullRequestLink, parent: ThreadPullRequestLink): boolean {
  const snapshot = link.snapshot;
  if (snapshot === null || snapshot.state === "open") return false;
  const landedAt = Date.parse(snapshot.mergedAt ?? snapshot.closedAt ?? "");
  const parentLinkedAt = Date.parse(parent.linkedAt);
  return !Number.isNaN(landedAt) && !Number.isNaN(parentLinkedAt) && landedAt < parentLinkedAt;
}

function linkedAtMs(link: ThreadPullRequestLink): number {
  const ms = Date.parse(link.linkedAt);
  return Number.isNaN(ms) ? 0 : ms;
}

function maxTimestamp(
  layers: ReadonlyArray<ThreadPullRequestLink>,
  read: (link: ThreadPullRequestLink) => number,
): number {
  let max = Number.NEGATIVE_INFINITY;
  for (const link of layers) {
    const value = read(link);
    if (value > max) max = value;
  }
  return max;
}

export type ThreadCurrentPullRequest =
  | { readonly kind: "single"; readonly link: ThreadPullRequestLink }
  | {
      readonly kind: "stack";
      readonly open: ReadonlyArray<ThreadPullRequestLink>;
      readonly top: ThreadPullRequestLink;
    };

function layersFromTop(chain: ThreadPullRequestChain): ReadonlyArray<ThreadPullRequestLink> {
  if (chain.layers.length <= 1) return chain.layers;
  // `.sort()` on a fresh array, not `.toSorted()`: this runs on Hermes, which has no ES2023
  // array methods, and a TypeError here is fatal on every mobile launch that renders a stack.
  return chain.layers
    .map((link, index) => ({ link, index, depth: chain.depths[index]! }))
    .sort((left, right) => right.depth - left.depth || right.index - left.index)
    .map((entry) => entry.link);
}

export interface ThreadPullRequestChain {
  readonly kind: "native" | "derived";
  readonly layers: ReadonlyArray<ThreadPullRequestLink>;
  /** One per layer: 0 for the base, parent's depth + 1 above it. Siblings share a depth. */
  readonly depths: ReadonlyArray<number>;
}

export type ThreadPullRequestBadge = {
  readonly state: "open" | "closed" | "merged" | "draft";
} & (
  | {
      readonly kind: "stack";
      readonly layers: number;
    }
  | { readonly kind: "pull-request"; readonly others: number }
);

/**
 * Thread pull request identity reads a link's URL through the hosts in `registry`, so each side
 * binds these once to its own registry.
 */
export function makeThreadPullRequests(
  registry: Pick<
    SourceControlDefinitionRegistry,
    "parseChangeRequestUrl" | "canonicalRepositoryKey" | "findByRepositoryKey"
  >,
) {
  const parse = (url: string) => registry.parseChangeRequestUrl(url)?.link ?? null;

  function normalizeThreadPullRequestKey(key: ThreadPullRequestKeySource): ThreadPullRequestKey {
    const parsed = key.url === undefined ? null : parse(key.url);
    const authority =
      key.authority ??
      (parsed?.repository === canonicalRepositoryPath(key.repository.trim()) &&
      parsed.number === key.number
        ? parsed.authority
        : undefined);
    const canonical = registry.canonicalRepositoryKey(
      `${(authority ?? key.host).trim().toLowerCase()}/${key.repository.trim().toLowerCase()}`,
    );
    const separator = canonical.indexOf("/");
    return {
      host: canonical.slice(0, separator),
      repository: canonical.slice(separator + 1),
      number: key.number,
    };
  }

  function legacyThreadPullRequestKey(
    linked: Pick<ThreadLinkedPullRequest, "repository" | "number" | "url">,
    fallbackHost?: string,
  ): ThreadPullRequestKey {
    const parsed = parse(linked.url);
    if (parsed !== null && parsed.number === linked.number) {
      if (
        parsed.authority !== undefined ||
        registry.findByRepositoryKey(`${parsed.host}/${parsed.repository}`) !== undefined
      ) {
        return normalizeThreadPullRequestKey(parsed);
      }
    }
    let host = fallbackHost;
    if (host === undefined) {
      try {
        host = new URL(linked.url).hostname;
      } catch {
        host = "unknown";
      }
    }
    return {
      host: host.trim().toLowerCase() || "unknown",
      repository: linked.repository.trim().toLowerCase(),
      number: linked.number,
    };
  }

  function threadPullRequestKeysEqual(
    left: ThreadPullRequestKeySource,
    right: ThreadPullRequestKeySource,
  ): boolean {
    return threadPullRequestKeyOf(left) === threadPullRequestKeyOf(right);
  }

  // Clients re-derive chains and badges on each render, and normalizing parses the
  // link's URL. Both links and their arrays keep identity until a link changes.
  const normalizedKeys = new WeakMap<ThreadPullRequestKeySource, ThreadPullRequestKey>();
  const chainsByLinks = new WeakMap<
    ReadonlyArray<ThreadPullRequestLink>,
    ReadonlyArray<ThreadPullRequestChain>
  >();
  const currentByLinks = new WeakMap<
    ReadonlyArray<ThreadPullRequestLink>,
    ThreadCurrentPullRequest | null
  >();
  const badgeByLinks = new WeakMap<
    ReadonlyArray<ThreadPullRequestLink>,
    ThreadPullRequestBadge | null
  >();

  function normalizedKeyOf(key: ThreadPullRequestKeySource): ThreadPullRequestKey {
    let normalized = normalizedKeys.get(key);
    if (normalized === undefined) {
      normalized = normalizeThreadPullRequestKey(key);
      normalizedKeys.set(key, normalized);
    }
    return normalized;
  }

  function threadPullRequestKeyOf(key: ThreadPullRequestKeySource): string {
    const normalized = normalizedKeyOf(key);
    return `${normalized.host}/${normalized.repository}#${normalized.number}`;
  }

  function resolveThreadCurrentPullRequest(
    links: ReadonlyArray<ThreadPullRequestLink>,
  ): ThreadCurrentPullRequest | null {
    if (currentByLinks.has(links)) return currentByLinks.get(links)!;
    const result = computeThreadCurrentPullRequest(links);
    currentByLinks.set(links, result);
    return result;
  }

  function computeThreadCurrentPullRequest(
    links: ReadonlyArray<ThreadPullRequestLink>,
  ): ThreadCurrentPullRequest | null {
    const visible = visibleThreadPullRequests(links);
    if (visible.length === 0) return null;
    const open = visible.filter(isOpen);
    if (open.length === 1) return { kind: "single", link: open[0]! };
    const chains = resolveThreadPullRequestChains(links);
    if (open.length > 1) {
      const openChains: Array<ReadonlyArray<ThreadPullRequestLink>> = [];
      for (const chain of chains) {
        const openLayers = layersFromTop(chain).filter(isOpen);
        if (openLayers.length > 0) openChains.push(openLayers);
      }
      const ordered =
        openChains.length === 1
          ? openChains[0]!
          : openChains
              .map((layers, index) => ({
                layers,
                index,
                newestLinkedAt: maxTimestamp(layers, linkedAtMs),
              }))
              .sort(
                (left, right) =>
                  right.newestLinkedAt - left.newestLinkedAt || left.index - right.index,
              )
              .flatMap((chain) => chain.layers);
      return { kind: "stack", open: ordered, top: ordered[0]! };
    }
    if (chains.length === 1) {
      return { kind: "single", link: layersFromTop(chains[0]!)[0]! };
    }
    let latest = visible[0]!;
    let latestTimestamp = latestUpdatedAt(latest);
    for (let index = 1; index < visible.length; index++) {
      const link = visible[index]!;
      const timestamp = latestUpdatedAt(link);
      if (timestamp > latestTimestamp) {
        latest = link;
        latestTimestamp = timestamp;
      }
    }
    return { kind: "single", link: latest };
  }

  function resolveThreadCurrentPullRequestLink(
    links: ReadonlyArray<ThreadPullRequestLink>,
  ): ThreadPullRequestLink | null {
    const current = resolveThreadCurrentPullRequest(links);
    if (current === null) return null;
    return current.kind === "single" ? current.link : current.top;
  }

  function resolveThreadPullRequestChains(
    links: ReadonlyArray<ThreadPullRequestLink>,
  ): ReadonlyArray<ThreadPullRequestChain> {
    const cached = chainsByLinks.get(links);
    if (cached !== undefined) return cached;
    const visible = visibleThreadPullRequests(links);
    const chains: Array<ThreadPullRequestChain> = [];
    const placed = new Set<string>();

    const nativeStacks = new Map<string, Array<ThreadPullRequestLink>>();
    for (const link of visible) {
      if (link.stack === null) continue;
      const key = normalizedKeyOf(link);
      const stackKey = `${key.host}/${key.repository}#stack:${link.stack.id}`;
      const members = nativeStacks.get(stackKey) ?? [];
      members.push(link);
      nativeStacks.set(stackKey, members);
    }
    for (const members of nativeStacks.values()) {
      // Saved snapshots can lag behind newer members of the same stack.
      const memberNumbers = new Set(members.map((member) => member.number));
      let layers = members[0]!.stack!.layers;
      let coverage = layers.filter((layer) => memberNumbers.has(layer.number)).length;
      for (const member of members.slice(1)) {
        const candidate = member.stack!.layers;
        const candidateCoverage = candidate.filter((layer) =>
          memberNumbers.has(layer.number),
        ).length;
        if (
          candidateCoverage > coverage ||
          (candidateCoverage === coverage && candidate.length > layers.length)
        ) {
          layers = candidate;
          coverage = candidateCoverage;
        }
      }
      const order = new Map(layers.map((layer, index) => [layer.number, index]));
      members.sort(
        (left, right) =>
          (order.get(left.number) ?? layers.length) - (order.get(right.number) ?? layers.length),
      );
      for (const member of members) placed.add(threadPullRequestKeyOf(member));
      chains.push({ kind: "native", layers: members, depths: members.map((_, index) => index) });
    }

    const remaining =
      placed.size === 0
        ? visible
        : visible.filter((link) => !placed.has(threadPullRequestKeyOf(link)));
    const branchKey = (link: ThreadPullRequestLink, branch: string) => {
      const key = normalizedKeyOf(link);
      return `${key.host}/${key.repository}:${branch}`;
    };
    const byHead = new Map<string, ThreadPullRequestLink | null>();
    for (const link of remaining) {
      if (link.snapshot === null) continue;
      const key = branchKey(link, link.snapshot.headBranch);
      byHead.set(key, byHead.has(key) ? null : link);
    }
    const parentOf = (link: ThreadPullRequestLink) => {
      if (link.snapshot === null) return undefined;
      const parent = byHead.get(branchKey(link, link.snapshot.baseBranch));
      return parent == null || parent === link || landedBeforeLinked(link, parent)
        ? undefined
        : parent;
    };
    const children = new Map<string, Array<ThreadPullRequestLink>>();
    for (const link of remaining) {
      const parent = parentOf(link);
      if (parent === undefined) continue;
      const key = threadPullRequestKeyOf(parent);
      const siblings = children.get(key) ?? [];
      siblings.push(link);
      children.set(key, siblings);
    }
    for (const base of remaining) {
      if (parentOf(base) !== undefined) continue;
      const layers: Array<ThreadPullRequestLink> = [];
      const depths: Array<number> = [];
      const pending: Array<{ readonly link: ThreadPullRequestLink; readonly depth: number }> = [
        { link: base, depth: 0 },
      ];
      for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        const key = threadPullRequestKeyOf(next.link);
        // Two links with one identity would otherwise share a child list and expand forever.
        if (placed.has(key)) continue;
        placed.add(key);
        layers.push(next.link);
        depths.push(next.depth);
        const below = children.get(key) ?? [];
        for (let index = below.length - 1; index >= 0; index -= 1) {
          pending.push({ link: below[index]!, depth: next.depth + 1 });
        }
      }
      if (layers.length > 0) chains.push({ kind: "derived", layers, depths });
    }
    for (const link of remaining) {
      if (!placed.has(threadPullRequestKeyOf(link))) {
        chains.push({ kind: "derived", layers: [link], depths: [0] });
      }
    }
    chainsByLinks.set(links, chains);
    return chains;
  }

  function resolveThreadPullRequestBadge(
    pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined,
    status?: (link: ThreadPullRequestLink) => {
      readonly state: NonNullable<ThreadPullRequestLink["snapshot"]>["state"];
      readonly isDraft?: boolean | undefined;
    } | null,
  ): ThreadPullRequestBadge | null {
    if (pullRequests === undefined || pullRequests.length === 0) return null;
    // A caller-supplied status reads live state, so only the snapshot-based badge is cacheable.
    if (status !== undefined) return computeThreadPullRequestBadge(pullRequests, status);
    if (badgeByLinks.has(pullRequests)) return badgeByLinks.get(pullRequests)!;
    const badge = computeThreadPullRequestBadge(pullRequests, (link) => link.snapshot);
    badgeByLinks.set(pullRequests, badge);
    return badge;
  }

  function computeThreadPullRequestBadge(
    pullRequests: ReadonlyArray<ThreadPullRequestLink>,
    status: (link: ThreadPullRequestLink) => {
      readonly state: NonNullable<ThreadPullRequestLink["snapshot"]>["state"];
      readonly isDraft?: boolean | undefined;
    } | null,
  ): ThreadPullRequestBadge | null {
    const visible = visibleThreadPullRequests(pullRequests);
    if (visible.length === 0) return null;
    let allDraft = true;
    let hasOpen = false;
    let allMerged = true;
    for (const link of visible) {
      const entry = status(link);
      const linkState = entry?.state ?? "open";
      if (linkState !== "open" || entry?.isDraft !== true) allDraft = false;
      if (linkState === "open") hasOpen = true;
      if (linkState !== "merged") allMerged = false;
    }
    const state: ThreadPullRequestBadge["state"] = allDraft
      ? "draft"
      : hasOpen
        ? "open"
        : allMerged
          ? "merged"
          : "closed";
    return visible.length > 1 && resolveThreadPullRequestChains(pullRequests).length === 1
      ? { kind: "stack", layers: visible.length, state }
      : { kind: "pull-request", others: visible.length - 1, state };
  }

  /** Older V2 event payloads stored one link; an explicit empty array means it was unlinked. */
  function threadPullRequestsOf(thread: {
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  }): ReadonlyArray<ThreadPullRequestLink> {
    if (thread.pullRequests !== undefined) return thread.pullRequests;
    const linked = thread.linkedPullRequest;
    return linked == null
      ? []
      : [
          {
            ...legacyThreadPullRequestKey(linked),
            url: linked.url,
            source: "manual",
            linkedAt: "1970-01-01T00:00:00.000Z",
            snapshot: null,
            stack: null,
          },
        ];
  }

  /** Unlinking the branch's own pull request leaves a tombstone, so it no longer stands in. */
  function isThreadPullRequestDismissed(
    links: ReadonlyArray<ThreadPullRequestLink>,
    url: string,
  ): boolean {
    const tombstones = links.filter((link) => link.source === "stack-dismissed");
    if (tombstones.length === 0) return false;
    const parsed = parse(url);
    const target = url.toLowerCase();
    return tombstones.some(
      (link) =>
        link.url.toLowerCase() === target ||
        (parsed !== null && threadPullRequestKeysEqual(link, parsed)),
    );
  }

  function applyThreadPullRequestLinkUpdate(
    thread: OrchestrationV2AppThread,
    updated: ThreadPullRequestLink,
  ): OrchestrationV2AppThread {
    // Links stored before a forge's key canonicalization widened (a TanStack Source companion
    // repository) can name one pull request twice; the update stands for both.
    let replaced = false;
    return {
      ...thread,
      pullRequests: threadPullRequestsOf(thread).flatMap((link) => {
        if (!threadPullRequestKeysEqual(link, updated)) return [link];
        if (replaced) return [];
        replaced = true;
        return [updated];
      }),
    };
  }

  function linkedPullRequestRepositories(
    links: ReadonlyArray<ThreadPullRequestLink>,
    issues: ReadonlyArray<ThreadIssueLink> = [],
  ): ReadonlyArray<LinkedPullRequestRepositoryOption> {
    const visible = visibleThreadPullRequests(links);
    const seenPullRequests = new Set<string>();
    const byKey = new Map<
      string,
      {
        readonly key: string;
        readonly host: string;
        readonly repository: string;
        readonly displayRepository: string;
        count: number;
      }
    >();
    const hostsByRepo = new Map<string, Set<string>>();
    for (const link of visible) {
      const prKey = threadPullRequestKeyOf(link);
      if (seenPullRequests.has(prKey)) continue;
      seenPullRequests.add(prKey);
      const normalized = normalizedKeyOf(link);
      const key = `${normalized.host}/${normalized.repository}`;
      const hosts = hostsByRepo.get(normalized.repository) ?? new Set<string>();
      hosts.add(normalized.host);
      hostsByRepo.set(normalized.repository, hosts);
      const existing = byKey.get(key);
      if (existing !== undefined) {
        existing.count += 1;
      } else {
        byKey.set(key, {
          key,
          host: normalized.host,
          repository: normalized.repository,
          displayRepository: link.repository.trim() || normalized.repository,
          count: 1,
        });
      }
    }
    for (const issue of issues) {
      const host = issue.host.trim().toLowerCase();
      const repository = issue.scope.trim().toLowerCase();
      const key = `${host}/${repository}`;
      const hosts = hostsByRepo.get(repository) ?? new Set<string>();
      hosts.add(host);
      hostsByRepo.set(repository, hosts);
      const existing = byKey.get(key);
      if (existing !== undefined) {
        existing.count += 1;
      } else {
        byKey.set(key, {
          key,
          host,
          repository,
          displayRepository: issue.scope.trim(),
          count: 1,
        });
      }
    }
    return [...byKey.values()]
      .map((entry): LinkedPullRequestRepositoryOption => {
        const multipleHosts = (hostsByRepo.get(entry.repository)?.size ?? 0) > 1;
        return {
          key: entry.key,
          host: entry.host,
          repository: entry.repository,
          label: multipleHosts
            ? `${entry.host}/${entry.displayRepository}`
            : entry.displayRepository,
          count: entry.count,
        };
      })
      .sort(
        (left, right) =>
          left.label.toLowerCase().localeCompare(right.label.toLowerCase()) ||
          left.key.localeCompare(right.key),
      );
  }

  function filterAndSortPullRequestListLines(
    chains: ReadonlyArray<ThreadPullRequestChain>,
    options: LinkedPullRequestListOptions = {},
  ): ReadonlyArray<PullRequestListLine> {
    const state = options.state ?? "all";
    const repository = options.repository?.trim().toLowerCase() || null;
    const sort = options.sort ?? "updated";
    const openFirst = options.openFirst === true;
    const getStatus = options.getStatus;
    const tokens = searchTokens(options.query);
    if (
      tokens.length === 0 &&
      state === "all" &&
      repository === null &&
      sort === "updated" &&
      !openFirst &&
      getStatus === undefined
    ) {
      return pullRequestListLines(chains);
    }

    type Unit = {
      readonly kind: ThreadPullRequestChain["kind"];
      readonly layers: ReadonlyArray<ThreadPullRequestLink>;
      readonly depths: ReadonlyArray<number>;
      readonly intactStack: boolean;
      readonly index: number;
      readonly updatedAt: number;
      readonly linkedAt: number;
      readonly repository: string;
      readonly host: string;
      readonly stateRank: number;
      readonly hasOpen: boolean;
    };

    const units: Array<Unit> = [];
    const buildUnit = (
      kind: ThreadPullRequestChain["kind"],
      layers: ReadonlyArray<ThreadPullRequestLink>,
      depths: ReadonlyArray<number>,
      intactStack: boolean,
    ) => {
      let updatedAt = Number.NEGATIVE_INFINITY;
      let linkedAt = Number.NEGATIVE_INFINITY;
      let stateRank = Number.POSITIVE_INFINITY;
      let hasOpen = false;
      for (const layer of layers) {
        const view = resolvedLinkView(layer, getStatus);
        if (view.updatedAtMs > updatedAt) updatedAt = view.updatedAtMs;
        const linked = linkedAtMs(layer);
        if (linked > linkedAt) linkedAt = linked;
        const rank = stateSortRank(view.state, view.isDraft);
        if (rank < stateRank) stateRank = rank;
        if (view.state === "open") hasOpen = true;
      }
      const bottom = normalizedKeyOf(layers[0]!);
      units.push({
        kind,
        layers,
        depths,
        intactStack,
        index: units.length,
        updatedAt,
        linkedAt,
        repository: bottom.repository,
        host: bottom.host,
        stateRank,
        hasOpen,
      });
    };

    for (const chain of chains) {
      const matched: Array<ThreadPullRequestLink> = [];
      for (const layer of chain.layers) {
        if (repository !== null) {
          const normalized = normalizedKeyOf(layer);
          if (`${normalized.host}/${normalized.repository}` !== repository) continue;
        }
        const view = resolvedLinkView(layer, getStatus);
        if (!matchesStateFilter(view.state, view.isDraft, state)) continue;
        if (!matchesPullRequestTokens(layer, view, tokens)) continue;
        matched.push(layer);
      }
      if (matched.length === 0) continue;
      if (matched.length === chain.layers.length) {
        buildUnit(chain.kind, chain.layers, chain.depths, chain.layers.length > 1);
      } else {
        // Partially filtered stacks flatten so surviving items never show an orphaned indent bar.
        for (const layer of matched) {
          buildUnit(chain.kind, [layer], [0], false);
        }
      }
    }

    units.sort((left, right) => {
      switch (sort) {
        case "updated":
          return (
            (openFirst ? Number(right.hasOpen) - Number(left.hasOpen) : 0) ||
            right.updatedAt - left.updatedAt ||
            left.index - right.index
          );
        case "linked":
          return (
            right.linkedAt - left.linkedAt ||
            right.updatedAt - left.updatedAt ||
            left.index - right.index
          );
        case "oldest":
          return left.updatedAt - right.updatedAt || left.index - right.index;
        case "repository":
          return (
            left.repository.localeCompare(right.repository) ||
            left.host.localeCompare(right.host) ||
            right.updatedAt - left.updatedAt ||
            left.index - right.index
          );
        case "state":
          return (
            left.stateRank - right.stateRank ||
            right.updatedAt - left.updatedAt ||
            left.index - right.index
          );
      }
    });

    return units.flatMap((unit) => {
      const bottom = unit.layers[0]!;
      const chainKey = `${bottom.host}/${bottom.repository}#${bottom.number}`;
      return unit.layers.map((link, index) => ({
        link,
        depth: unit.depths[index]!,
        chainKey,
        stack:
          index === 0 && unit.intactStack ? { kind: unit.kind, size: unit.layers.length } : null,
      }));
    });
  }

  return {
    normalizeThreadPullRequestKey,
    legacyThreadPullRequestKey,
    threadPullRequestKeysEqual,
    threadPullRequestKeyOf,
    resolveThreadCurrentPullRequest,
    resolveThreadCurrentPullRequestLink,
    resolveThreadPullRequestChains,
    resolveThreadPullRequestBadge,
    threadPullRequestsOf,
    isThreadPullRequestDismissed,
    applyThreadPullRequestLinkUpdate,
    linkedPullRequestRepositories,
    filterAndSortPullRequestListLines,
  };
}

export interface PullRequestListLine {
  readonly link: ThreadPullRequestLink;
  readonly depth: number;
  readonly chainKey: string;
  readonly stack: { readonly kind: ThreadPullRequestChain["kind"]; readonly size: number } | null;
}

function chainKeyOf(chain: ThreadPullRequestChain): string {
  const bottom = chain.layers[0]!;
  return `${bottom.host}/${bottom.repository}#${bottom.number}`;
}

const listLinesByChains = new WeakMap<
  ReadonlyArray<ThreadPullRequestChain>,
  ReadonlyArray<PullRequestListLine>
>();

export function pullRequestListLines(
  chains: ReadonlyArray<ThreadPullRequestChain>,
): ReadonlyArray<PullRequestListLine> {
  const cached = listLinesByChains.get(chains);
  if (cached !== undefined) return cached;
  const ordered = chains
    .map((chain, index) => ({
      chain,
      index,
      updatedAt: maxTimestamp(chain.layers, latestUpdatedAt),
    }))
    .sort((left, right) => right.updatedAt - left.updatedAt || left.index - right.index);
  const lines = ordered.flatMap(({ chain }) => {
    const chainKey = chainKeyOf(chain);
    return chain.layers.map((link, index) => ({
      link,
      depth: chain.depths[index]!,
      chainKey,
      stack:
        index === 0 && chain.layers.length > 1
          ? { kind: chain.kind, size: chain.layers.length }
          : null,
    }));
  });
  listLinesByChains.set(chains, lines);
  return lines;
}
