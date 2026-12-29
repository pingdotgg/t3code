import type {
  ReviewCommitGraphCommit,
  ReviewCommitGraphRef,
  ReviewCommitGraphResult,
  ReviewCommitGraphUncommitted,
  ReviewDiffPreviewResult,
} from "@t3tools/contracts/review";

export interface GitGraphLaneColor {
  readonly light: string;
  readonly dark: string;
}

// Index 0 is reserved for the HEAD first-parent spine; side branches cycle 1..N-1.
export const GIT_GRAPH_LANE_COLORS: ReadonlyArray<GitGraphLaneColor> = [
  { light: "#2563eb", dark: "#60a5fa" },
  { light: "#d95926", dark: "#fb923c" },
  { light: "#059669", dark: "#34d399" },
  { light: "#9333ea", dark: "#c084fc" },
  { light: "#b45309", dark: "#fbbf24" },
  { light: "#db2777", dark: "#f472b6" },
];

export const GIT_GRAPH_UNCOMMITTED_COLOR: GitGraphLaneColor = {
  light: "#64748b",
  dark: "#94a3b8",
};

export interface GitGraphRefPaletteEntry {
  readonly light: { readonly fg: string; readonly bg: string; readonly border: string };
  readonly dark: { readonly fg: string; readonly bg: string; readonly border: string };
}

const GIT_GRAPH_LANE_BADGE_COLORS: ReadonlyArray<GitGraphRefPaletteEntry> = [
  {
    light: { fg: "#1d4ed8", bg: "#eff6ff", border: "#93c5fd" },
    dark: { fg: "#93c5fd", bg: "#172554", border: "#1d4ed8" },
  },
  {
    light: { fg: "#c2410c", bg: "#fff7ed", border: "#fdba74" },
    dark: { fg: "#fdba74", bg: "#431407", border: "#c2410c" },
  },
  {
    light: { fg: "#047857", bg: "#ecfdf5", border: "#6ee7b7" },
    dark: { fg: "#6ee7b7", bg: "#052e16", border: "#047857" },
  },
  {
    light: { fg: "#6d28d9", bg: "#f5f3ff", border: "#c4b5fd" },
    dark: { fg: "#c4b5fd", bg: "#2e1065", border: "#6d28d9" },
  },
  {
    light: { fg: "#b45309", bg: "#fffbeb", border: "#fcd34d" },
    dark: { fg: "#fcd34d", bg: "#451a03", border: "#b45309" },
  },
  {
    light: { fg: "#be185d", bg: "#fdf2f8", border: "#f9a8d4" },
    dark: { fg: "#f9a8d4", bg: "#500724", border: "#be185d" },
  },
];

const GIT_GRAPH_TAG_BADGE_COLOR: GitGraphRefPaletteEntry = {
  light: { fg: "#a16207", bg: "#fefce8", border: "#fde047" },
  dark: { fg: "#fde047", bg: "#422006", border: "#a16207" },
};

export function gitGraphLaneColor(colorIndex: number, dark: boolean): string {
  if (colorIndex < 0) {
    return dark ? GIT_GRAPH_UNCOMMITTED_COLOR.dark : GIT_GRAPH_UNCOMMITTED_COLOR.light;
  }
  const entry = GIT_GRAPH_LANE_COLORS[colorIndex % GIT_GRAPH_LANE_COLORS.length]!;
  return dark ? entry.dark : entry.light;
}

export function gitGraphRefBadgeColors(
  ref: ReviewCommitGraphRef,
  colorIndex: number,
): GitGraphRefPaletteEntry {
  if (ref.kind === "tag") return GIT_GRAPH_TAG_BADGE_COLOR;
  const safeIndex = colorIndex < 0 ? 0 : colorIndex;
  return GIT_GRAPH_LANE_BADGE_COLORS[safeIndex % GIT_GRAPH_LANE_BADGE_COLORS.length]!;
}

export interface GitGraphIncomingEdge {
  readonly fromLane: number;
  readonly colorIndex: number;
  readonly dashed?: boolean;
}

export interface GitGraphPassingLane {
  readonly lane: number;
  readonly colorIndex: number;
  readonly dashed?: boolean;
}

export interface GitGraphOutgoingEdge {
  readonly toLane: number;
  readonly colorIndex: number;
  readonly dashed?: boolean;
}

interface GitGraphRailGeometry {
  readonly lane: number;
  readonly colorIndex: number;
  readonly isMerge: boolean;
  readonly incoming: ReadonlyArray<GitGraphIncomingEdge>;
  readonly passing: ReadonlyArray<GitGraphPassingLane>;
  readonly outgoing: ReadonlyArray<GitGraphOutgoingEdge>;
  readonly hasOffWindowParents: boolean;
}

export type GitGraphLayoutRow<
  T extends Pick<ReviewCommitGraphCommit, "sha" | "parents"> = ReviewCommitGraphCommit,
> =
  | (GitGraphRailGeometry & { readonly kind: "commit"; readonly commit: T })
  | (GitGraphRailGeometry & {
      readonly kind: "uncommitted";
      readonly uncommitted: ReviewCommitGraphUncommitted;
    });

export interface GitGraphLayout<
  T extends Pick<ReviewCommitGraphCommit, "sha" | "parents"> = ReviewCommitGraphCommit,
> {
  readonly rows: ReadonlyArray<GitGraphLayoutRow<T>>;
  readonly maxLanes: number;
}

interface ActiveLaneSlot {
  readonly sha: string;
  readonly colorIndex: number;
  readonly dashed?: boolean;
}

const DEFAULT_MAX_VISIBLE_LANES = 10;

function resolveHeadCommit<
  T extends Pick<ReviewCommitGraphCommit, "sha" | "parents"> & {
    readonly refs?: ReadonlyArray<ReviewCommitGraphRef>;
  },
>(commits: readonly T[], headSha: string | null | undefined): T | undefined {
  if (headSha !== undefined) {
    return headSha === null ? undefined : commits.find((commit) => commit.sha === headSha);
  }
  return commits.find((commit) => commit.refs?.some((ref) => ref.isCurrent === true)) ?? commits[0];
}

function collectPrimarySpine<
  T extends Pick<ReviewCommitGraphCommit, "sha" | "parents"> & {
    readonly refs?: ReadonlyArray<ReviewCommitGraphRef>;
  },
>(commits: readonly T[], headCommit: T | undefined): Set<string> {
  if (!headCommit) return new Set();
  const bySha = new Map<string, T>();
  for (const commit of commits) {
    bySha.set(commit.sha, commit);
  }
  const spine = new Set<string>();
  let cursor: T | undefined = headCommit;
  while (cursor && !spine.has(cursor.sha)) {
    spine.add(cursor.sha);
    const firstParent: string | undefined = cursor.parents[0];
    cursor = firstParent ? bySha.get(firstParent) : undefined;
  }
  return spine;
}

// Commits precede their parents (`git log --date-order`). Lane 0 and color 0 are reserved for
// the HEAD first-parent spine; side branches keep distinct lineage colors, converge directly into
// their parent's row, and cap active lanes so pathological histories never push text off-screen.
export function layoutGitGraph<
  T extends Pick<ReviewCommitGraphCommit, "sha" | "parents"> & {
    readonly refs?: ReadonlyArray<ReviewCommitGraphRef>;
  },
>(
  commits: readonly T[],
  options?: {
    /** Explicit resolved HEAD SHA from the server; `null` means unborn, omitted infers from refs. */
    readonly headSha?: string | null | undefined;
    readonly uncommitted?: ReviewCommitGraphUncommitted | null | undefined;
    readonly maxVisibleLanes?: number | undefined;
  },
): GitGraphLayout<T> {
  const uncommitted =
    options?.uncommitted && options.uncommitted.fileCount > 0 ? options.uncommitted : null;
  const maxVisibleLanes = Math.max(2, options?.maxVisibleLanes ?? DEFAULT_MAX_VISIBLE_LANES);
  const visible = new Set(commits.map((commit) => commit.sha));
  const headCommit = resolveHeadCommit(commits, options?.headSha);
  const spine = collectPrimarySpine(commits, headCommit);
  let remainingSpine = spine.size;
  const lanes: Array<ActiveLaneSlot | null> = [];
  const drawn = new Set<string>();
  const sideColorCount = Math.max(1, GIT_GRAPH_LANE_COLORS.length - 1);
  let nextSideColor = 1;

  const reserveLane = (startIndex: number): number | null => {
    for (let index = startIndex; index < Math.min(lanes.length, maxVisibleLanes); index++) {
      if (lanes[index] === null) return index;
    }
    const next = Math.max(startIndex, lanes.length);
    return next < maxVisibleLanes ? next : null;
  };

  const allocateSideColor = (targetLane: number): number => {
    const leftColor = targetLane > 0 ? lanes[targetLane - 1]?.colorIndex : undefined;
    const rightColor = lanes[targetLane + 1]?.colorIndex;
    let chosen = nextSideColor;
    for (let offset = 0; offset < sideColorCount; offset++) {
      const candidate = 1 + ((nextSideColor - 1 + offset) % sideColorCount);
      if (candidate !== leftColor && candidate !== rightColor) {
        chosen = candidate;
        break;
      }
    }
    nextSideColor = 1 + (chosen % sideColorCount);
    return chosen;
  };

  const rows: Array<GitGraphLayoutRow<T>> = [];
  let maxLanes = commits.length > 0 || uncommitted !== null ? 1 : 0;

  if (uncommitted !== null) {
    const outgoing: GitGraphOutgoingEdge[] = [];
    const headOffWindow =
      options?.headSha !== undefined && options.headSha !== null && headCommit === undefined;
    if (headCommit) {
      lanes[0] = { sha: headCommit.sha, colorIndex: -1, dashed: true };
      outgoing.push({ toLane: 0, colorIndex: -1, dashed: true });
    }
    rows.push({
      kind: "uncommitted",
      uncommitted,
      lane: 0,
      colorIndex: -1,
      isMerge: false,
      incoming: [],
      passing: [],
      outgoing,
      hasOffWindowParents: headOffWindow,
    });
  }

  for (const commit of commits) {
    const isSpine = spine.has(commit.sha);
    const matchingLanes: number[] = [];
    lanes.forEach((slot, index) => {
      if (slot?.sha === commit.sha) matchingLanes.push(index);
    });

    let lane: number;
    let colorIndex: number;
    if (isSpine && (lanes[0] === undefined || lanes[0] === null || lanes[0].sha === commit.sha)) {
      lane = 0;
      colorIndex = 0;
    } else if (matchingLanes.length > 0) {
      lane = matchingLanes[0]!;
      colorIndex = lanes[lane]!.colorIndex;
    } else {
      const free = isSpine ? 0 : reserveLane(remainingSpine > 0 ? 1 : 0);
      lane = free ?? maxVisibleLanes - 1;
      colorIndex = isSpine ? 0 : allocateSideColor(lane);
    }

    const incoming: GitGraphIncomingEdge[] = matchingLanes.map((fromLane) => {
      const slot = lanes[fromLane]!;
      return {
        fromLane,
        colorIndex: slot.colorIndex,
        ...(slot.dashed ? { dashed: true } : {}),
      };
    });
    for (const index of matchingLanes) {
      lanes[index] = null;
    }
    // Explicitly terminate any displaced rail at this lane so passing never draws an unrelated line
    // through this commit's dot when maxVisibleLanes overflows or HEAD reclaims lane 0.
    while (lanes.length <= lane) lanes.push(null);
    lanes[lane] = null;
    if (isSpine) remainingSpine -= 1;
    drawn.add(commit.sha);

    const passing: GitGraphPassingLane[] = [];
    lanes.forEach((slot, index) => {
      if (slot !== null) {
        passing.push({
          lane: index,
          colorIndex: slot.colorIndex,
          ...(slot.dashed ? { dashed: true } : {}),
        });
      }
    });

    const outgoing: GitGraphOutgoingEdge[] = [];
    const emittedParents = new Set<string>();
    let hasOffWindowParents = false;
    for (let parentIndex = 0; parentIndex < commit.parents.length; parentIndex++) {
      const parent = commit.parents[parentIndex]!;
      // Ignore parents outside the loaded window or already drawn above (out-of-order safety).
      if (!visible.has(parent) || drawn.has(parent)) {
        hasOffWindowParents = true;
        continue;
      }
      if (emittedParents.has(parent)) continue;
      emittedParents.add(parent);

      let target: number | null;
      let edgeColor: number;
      if (parentIndex === 0 && isSpine && lane === 0) {
        target = 0;
        edgeColor = 0;
      } else if (parentIndex === 0) {
        target = lane;
        edgeColor = colorIndex;
      } else {
        target = reserveLane(remainingSpine > 0 || (isSpine && lane === 0) ? 1 : 0);
        edgeColor = target === null ? colorIndex : allocateSideColor(target);
      }

      if (target === null) {
        hasOffWindowParents = true;
        continue;
      }
      while (lanes.length <= target) lanes.push(null);
      lanes[target] = { sha: parent, colorIndex: edgeColor };
      outgoing.push({ toLane: target, colorIndex: edgeColor });
    }

    maxLanes = Math.min(maxVisibleLanes, Math.max(maxLanes, lane + 1, lanes.length));
    while (lanes.at(-1) === null) lanes.pop();

    rows.push({
      kind: "commit",
      commit,
      lane,
      colorIndex,
      isMerge: commit.parents.length > 1,
      incoming,
      passing,
      outgoing,
      hasOffWindowParents,
    });
  }

  return { rows, maxLanes };
}

export function appendCommitGraphPage<T extends Pick<ReviewCommitGraphCommit, "sha">>(
  existing: ReadonlyArray<T>,
  nextPage: ReadonlyArray<T>,
): ReadonlyArray<T> {
  if (nextPage.length === 0) return existing;
  const seen = new Set(existing.map((commit) => commit.sha));
  const appended: T[] = [];
  for (const commit of nextPage) {
    if (seen.has(commit.sha)) continue;
    seen.add(commit.sha);
    appended.push(commit);
  }
  return appended.length === 0 ? existing : [...existing, ...appended];
}

export interface GitGraphPaginationState {
  readonly scopeKey: string;
  readonly snapshotToken: string | undefined;
  readonly commits: ReadonlyArray<ReviewCommitGraphCommit>;
  readonly truncated: boolean;
  readonly loadMoreError: string | null;
  readonly snapshotStale: boolean;
}

export interface GitGraphPageView {
  readonly commits: ReadonlyArray<ReviewCommitGraphCommit>;
  readonly hasMore: boolean;
  readonly snapshotToken: string | undefined;
  readonly loadMoreError: string | null;
  readonly snapshotStale: boolean;
}

/**
 * Resolves the active commit list for a scope, preserving loaded pages across live refreshes
 * whenever the server's snapshot token still matches.
 */
export function resolveGitGraphPageView(
  page0: ReviewCommitGraphResult | null,
  pagination: GitGraphPaginationState | null,
  scopeKey: string,
): GitGraphPageView {
  if (page0 !== null && !page0.isRepo) {
    return {
      commits: [],
      hasMore: false,
      snapshotToken: undefined,
      loadMoreError: null,
      snapshotStale: false,
    };
  }
  const matchesScope = pagination !== null && pagination.scopeKey === scopeKey;
  const matchesSnapshot =
    matchesScope &&
    (page0 === null ||
      page0.snapshotToken === undefined ||
      pagination.snapshotToken === undefined ||
      pagination.snapshotToken === page0.snapshotToken);
  if (matchesSnapshot) {
    const commits =
      page0 !== null && page0.commits.length > 0
        ? (() => {
            const freshBySha = new Map(page0.commits.map((commit) => [commit.sha, commit]));
            return pagination.commits.map((commit) => freshBySha.get(commit.sha) ?? commit);
          })()
        : pagination.commits;
    return {
      commits,
      hasMore: pagination.truncated && !pagination.snapshotStale,
      snapshotToken: pagination.snapshotToken ?? page0?.snapshotToken,
      loadMoreError: pagination.loadMoreError,
      snapshotStale: pagination.snapshotStale,
    };
  }
  return {
    commits: page0?.commits ?? [],
    hasMore: page0?.truncated ?? false,
    snapshotToken: page0?.snapshotToken,
    loadMoreError: null,
    snapshotStale: false,
  };
}

export function applyGitGraphPageResult(params: {
  readonly scopeKey: string;
  readonly expectedSnapshotToken: string | undefined;
  readonly baseCommits: ReadonlyArray<ReviewCommitGraphCommit>;
  readonly nextPage: ReviewCommitGraphResult;
}): GitGraphPaginationState {
  if (params.nextPage.snapshotStale) {
    return {
      scopeKey: params.scopeKey,
      snapshotToken: params.expectedSnapshotToken,
      commits: params.baseCommits,
      truncated: false,
      loadMoreError: null,
      snapshotStale: true,
    };
  }
  const merged = appendCommitGraphPage(params.baseCommits, params.nextPage.commits);
  const madeProgress = merged.length > params.baseCommits.length;
  return {
    scopeKey: params.scopeKey,
    snapshotToken: params.nextPage.snapshotToken ?? params.expectedSnapshotToken,
    commits: merged,
    truncated: madeProgress && params.nextPage.truncated,
    loadMoreError: null,
    snapshotStale: !madeProgress && params.nextPage.truncated,
  };
}

function refPriority(ref: ReviewCommitGraphRef): number {
  if (ref.isCurrent) return 0;
  switch (ref.kind) {
    case "head":
      return 0;
    case "branch":
      return 1;
    case "tag":
      return 2;
    case "remote":
      return 3;
  }
}

export function orderCommitRefs(
  refs: ReadonlyArray<ReviewCommitGraphRef>,
): ReadonlyArray<ReviewCommitGraphRef> {
  if (refs.length <= 1) return refs;
  return [...refs].sort((a, b) => refPriority(a) - refPriority(b));
}

export interface GitGraphRefBadge {
  readonly ref: ReviewCommitGraphRef;
  readonly syncedRemotes: ReadonlyArray<string>;
}

// Collapse `<remote>/<branch>` onto a matching local `<branch>` pointing at the same commit
// so synced branches take one badge slot while keeping full ref names available in details.
function compactCommitRefs(
  refs: ReadonlyArray<ReviewCommitGraphRef>,
): ReadonlyArray<GitGraphRefBadge> {
  const ordered = orderCommitRefs(refs);
  const localBranchNames = new Set<string>();
  for (const ref of ordered) {
    if (ref.kind === "branch") localBranchNames.add(ref.name);
  }
  const remotesByBranch = new Map<string, string[]>();
  const absorbedRemotes = new Set<ReviewCommitGraphRef>();
  for (const ref of ordered) {
    if (ref.kind !== "remote") continue;
    const slash = ref.name.indexOf("/");
    if (slash <= 0 || slash === ref.name.length - 1) continue;
    const remoteName = ref.name.slice(0, slash);
    const branchName = ref.name.slice(slash + 1);
    if (!localBranchNames.has(branchName)) continue;
    const existing = remotesByBranch.get(branchName);
    if (existing) existing.push(remoteName);
    else remotesByBranch.set(branchName, [remoteName]);
    absorbedRemotes.add(ref);
  }
  const badges: GitGraphRefBadge[] = [];
  for (const ref of ordered) {
    if (absorbedRemotes.has(ref)) continue;
    badges.push({
      ref,
      syncedRemotes: ref.kind === "branch" ? (remotesByBranch.get(ref.name) ?? []) : [],
    });
  }
  return badges;
}

export function partitionCommitRefs(
  refs: ReadonlyArray<ReviewCommitGraphRef>,
  maxVisible: number,
): {
  readonly visible: ReadonlyArray<GitGraphRefBadge>;
  readonly overflow: ReadonlyArray<GitGraphRefBadge>;
} {
  const compacted = compactCommitRefs(refs);
  return {
    visible: compacted.slice(0, maxVisible),
    overflow: compacted.slice(maxVisible),
  };
}

export interface GitGraphDiffPreviewSummary {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly incomplete: boolean;
}

export function summarizeCommitGraphDiffPreview(
  preview: Pick<ReviewDiffPreviewResult, "sources" | "incomplete"> | null | undefined,
): GitGraphDiffPreviewSummary | null {
  const source = preview?.sources[0];
  const files = source?.files;
  if (!files) return null;
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return {
    fileCount: files.length,
    additions,
    deletions,
    incomplete: preview?.incomplete === true || source.truncated,
  };
}

/**
 * Deterministic 16-character hex key for scoping Git review section IDs by repository path while
 * staying well within the 255-character review-comment sectionId limit.
 */
export function gitGraphRepositoryScopeKey(repositoryScope: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < repositoryScope.length; i++) {
    const code = repositoryScope.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function gitGraphStatusDetail(
  branchRevision: string | undefined,
  workingTreeRevision: string | undefined,
): string | undefined {
  return branchRevision === undefined && workingTreeRevision === undefined
    ? undefined
    : `${branchRevision ?? ""}|${workingTreeRevision ?? ""}`;
}

export interface GitGraphRailMetrics {
  readonly step: number;
  readonly width: number;
}

export function gitGraphRailMetrics(
  maxLanes: number,
  maxRailWidth: number,
  defaultLaneWidth = 14,
  minLaneWidth = 10,
): GitGraphRailMetrics {
  const step =
    maxLanes <= 0
      ? defaultLaneWidth
      : Math.max(minLaneWidth, Math.min(defaultLaneWidth, Math.floor(maxRailWidth / maxLanes)));
  const width = Math.min(maxRailWidth, Math.max(step, maxLanes * step));
  return { step, width };
}

export function gitGraphContinuationLanes(
  row: GitGraphLayoutRow<ReviewCommitGraphCommit>,
): ReadonlyArray<GitGraphPassingLane> {
  return [
    ...row.passing,
    ...row.outgoing
      .filter((edge) => !row.passing.some((passing) => passing.lane === edge.toLane))
      .map((edge) => ({
        lane: edge.toLane,
        colorIndex: edge.colorIndex,
        ...(edge.dashed ? { dashed: true } : {}),
      })),
  ];
}

export interface GitGraphRailVerticalSegment {
  readonly key: string;
  readonly x: number;
  readonly y1: number;
  readonly y2: number;
  readonly colorIndex: number;
  readonly dashed: boolean;
}

export interface GitGraphRailElbowSegment {
  readonly key: string;
  readonly fromX: number;
  readonly toX: number;
  readonly y1: number;
  readonly y2: number;
  readonly colorIndex: number;
  readonly dashed: boolean;
  readonly direction: "incoming" | "outgoing";
}

export interface GitGraphRailSegments {
  readonly step: number;
  readonly width: number;
  readonly nodeX: number;
  readonly isCurrent: boolean;
  readonly isUncommitted: boolean;
  readonly verticals: ReadonlyArray<GitGraphRailVerticalSegment>;
  readonly elbows: ReadonlyArray<GitGraphRailElbowSegment>;
  readonly offWindowBranchColorIndex: number | null;
}

export function buildGitGraphRailSegments(
  row: GitGraphLayoutRow<ReviewCommitGraphCommit>,
  options: {
    readonly maxLanes: number;
    readonly maxRailWidth: number;
    readonly rowHeight: number;
    readonly midY: number;
    readonly roundX?: boolean;
  },
): GitGraphRailSegments {
  const { step, width } = gitGraphRailMetrics(options.maxLanes, options.maxRailWidth);
  const laneX = (lane: number) => {
    const raw = step / 2 + lane * step;
    return options.roundX ? Math.round(raw) : raw;
  };
  const nodeX = laneX(row.lane);
  const isUncommitted = row.kind === "uncommitted";
  const isCurrent = row.kind === "commit" && row.commit.refs.some((ref) => ref.isCurrent === true);
  const straightIncoming = row.incoming.find((edge) => edge.fromLane === row.lane);
  const straightOutgoing = row.outgoing.find((edge) => edge.toLane === row.lane);
  const sameColorStraight =
    straightIncoming !== undefined &&
    straightOutgoing !== undefined &&
    straightIncoming.colorIndex === straightOutgoing.colorIndex &&
    Boolean(straightIncoming.dashed) === Boolean(straightOutgoing.dashed);

  const verticals: GitGraphRailVerticalSegment[] = [];
  const elbows: GitGraphRailElbowSegment[] = [];

  for (const passingLane of row.passing) {
    verticals.push({
      key: `p${passingLane.lane}`,
      x: laneX(passingLane.lane),
      y1: 0,
      y2: options.rowHeight,
      colorIndex: passingLane.colorIndex,
      dashed: Boolean(passingLane.dashed),
    });
  }

  if (sameColorStraight) {
    verticals.push({
      key: `s${row.lane}`,
      x: nodeX,
      y1: 0,
      y2: options.rowHeight,
      colorIndex: straightIncoming.colorIndex,
      dashed: Boolean(straightIncoming.dashed),
    });
  }

  for (const edge of row.incoming) {
    if (edge.fromLane === row.lane) {
      if (sameColorStraight) continue;
      verticals.push({
        key: `i${edge.fromLane}`,
        x: nodeX,
        y1: 0,
        y2: options.midY,
        colorIndex: edge.colorIndex,
        dashed: Boolean(edge.dashed),
      });
      continue;
    }
    elbows.push({
      key: `i${edge.fromLane}`,
      fromX: laneX(edge.fromLane),
      toX: nodeX,
      y1: 0,
      y2: options.midY,
      colorIndex: edge.colorIndex,
      dashed: Boolean(edge.dashed),
      direction: "incoming",
    });
  }

  for (const edge of row.outgoing) {
    if (edge.toLane === row.lane) {
      if (sameColorStraight) continue;
      verticals.push({
        key: `o${edge.toLane}`,
        x: nodeX,
        y1: options.midY,
        y2: options.rowHeight,
        colorIndex: edge.colorIndex,
        dashed: Boolean(edge.dashed),
      });
      continue;
    }
    elbows.push({
      key: `o${edge.toLane}`,
      fromX: nodeX,
      toX: laneX(edge.toLane),
      y1: options.midY,
      y2: options.rowHeight,
      colorIndex: edge.colorIndex,
      dashed: Boolean(edge.dashed),
      direction: "outgoing",
    });
  }

  let offWindowBranchColorIndex: number | null = null;
  if (row.hasOffWindowParents) {
    if (row.outgoing.length === 0) {
      verticals.push({
        key: "ow",
        x: nodeX,
        y1: options.midY,
        y2: options.rowHeight,
        colorIndex: row.colorIndex,
        dashed: true,
      });
    } else {
      offWindowBranchColorIndex =
        1 + (Math.max(0, row.colorIndex) % (GIT_GRAPH_LANE_COLORS.length - 1));
    }
  }

  return {
    step,
    width,
    nodeX,
    isCurrent,
    isUncommitted,
    verticals,
    elbows,
    offWindowBranchColorIndex,
  };
}

export interface GitGraphRailSvgPath {
  readonly key: string;
  readonly d: string;
  readonly colorIndex: number;
  readonly dashArray?: string;
}

export interface GitGraphRailSvgModel {
  readonly width: number;
  readonly nodeX: number;
  readonly isCurrent: boolean;
  readonly isUncommitted: boolean;
  readonly paths: ReadonlyArray<GitGraphRailSvgPath>;
}

export function buildGitGraphRailSvg(
  row: GitGraphLayoutRow<ReviewCommitGraphCommit>,
  options: {
    readonly maxLanes: number;
    readonly maxRailWidth: number;
    readonly rowHeight: number;
    readonly midY: number;
    readonly dashArray: string;
    readonly offWindowDashArray: string;
  },
): GitGraphRailSvgModel {
  const geometry = buildGitGraphRailSegments(row, options);
  const paths: GitGraphRailSvgPath[] = [];

  for (const segment of geometry.verticals) {
    paths.push({
      key: segment.key,
      d: `M${segment.x} ${segment.y1}V${segment.y2}`,
      colorIndex: segment.colorIndex,
      ...(segment.dashed ? { dashArray: options.dashArray } : {}),
    });
  }

  for (const elbow of geometry.elbows) {
    const span = elbow.y2 - elbow.y1;
    paths.push({
      key: elbow.key,
      d: `M${elbow.fromX} ${elbow.y1} C${elbow.fromX} ${elbow.y1 + span * 0.65} ${elbow.toX} ${elbow.y1 + span * 0.35} ${elbow.toX} ${elbow.y2}`,
      colorIndex: elbow.colorIndex,
      ...(elbow.dashed ? { dashArray: options.dashArray } : {}),
    });
  }

  if (geometry.offWindowBranchColorIndex !== null) {
    const clampX = (offset: number) => Math.min(geometry.width - 1.5, geometry.nodeX + offset);
    const padY = Math.min(8, Math.max(6, Math.round((options.rowHeight - options.midY) * 0.35)));
    paths.push({
      key: "ow-branch",
      d: `M${geometry.nodeX} ${options.midY} C${clampX(4)} ${options.midY + padY} ${clampX(6)} ${options.rowHeight - padY} ${clampX(7)} ${options.rowHeight - 2}`,
      colorIndex: geometry.offWindowBranchColorIndex,
      dashArray: options.offWindowDashArray,
    });
  }

  return {
    width: geometry.width,
    nodeX: geometry.nodeX,
    isCurrent: geometry.isCurrent,
    isUncommitted: geometry.isUncommitted,
    paths,
  };
}
