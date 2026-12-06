import { mFallback, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import type { WorkflowStep } from "@t3tools/contracts";

import type {
  WorkflowBeat,
  WorkflowFeedRow,
  WorkflowQuickSteps,
  WorkflowTogether,
} from "./workflows.ts";
import { workflowStepTime } from "./workflows.ts";

const SEGMENT_SPLIT_RE = /\s*·\s*/;
const POOL_SEGMENT_RE = /^@pool:([^#]+?)(?:#\d+)?$/;
const NUMBERED_LABEL_RE = /^(.+?)\s+(\d+)$/;

export interface WorkflowTreeSummary {
  readonly totalBeats: number;
  readonly agentCount: number;
  readonly childRunCount: number;
  readonly askCount: number;
  readonly stepCount: number;
  readonly waitCount: number;
  readonly retryCount: number;
  readonly runningCount: number;
  readonly workingCount: number;
  readonly askingCount: number;
  readonly failedCount: number;
  /** Longest pool/wait/sleep duration inside this group, for summary context. */
  readonly waitedMs: number;
  readonly startMs: number;
  readonly endMs: number;
}

export interface WorkflowTreeStepNode {
  readonly kind: "step";
  readonly key: string;
  readonly label: string;
  readonly beat: WorkflowBeat;
  /** Finished non-milestone helper steps paired under this milestone (e.g. setup/prepare). */
  readonly helpers: ReadonlyArray<WorkflowBeat | WorkflowQuickSteps>;
  readonly milestone: boolean;
}

export interface WorkflowTreeQuickNode {
  readonly kind: "quick";
  readonly key: string;
  readonly row: WorkflowQuickSteps;
  /** Step names stripped of enclosing section prefixes. */
  readonly stepLabels: ReadonlyArray<string>;
}

export interface WorkflowTreePoolWait {
  readonly pool: string;
  readonly beats: ReadonlyArray<WorkflowBeat>;
  readonly running: boolean;
  readonly durationMs: number;
}

export interface WorkflowTreeLane {
  readonly key: string;
  readonly label: string;
  readonly primary: WorkflowBeat;
  readonly helpers: ReadonlyArray<WorkflowBeat | WorkflowQuickSteps>;
  readonly milestone: boolean;
}

export interface WorkflowTreeForkNode {
  readonly kind: "fork";
  readonly key: string;
  /** Shared label for the fork (e.g. "capture"), or null when branches share no prefix. */
  readonly label: string | null;
  readonly lanes: ReadonlyArray<WorkflowTreeLane>;
  /** Fork-level pool queue waits folded into a quiet header note. */
  readonly waits: ReadonlyArray<WorkflowTreePoolWait>;
  readonly summary: WorkflowTreeSummary;
  readonly defaultOpen: boolean;
}

export interface WorkflowTreeSectionNode {
  readonly kind: "section";
  readonly key: string;
  readonly label: string;
  readonly children: ReadonlyArray<WorkflowTreeNode>;
  readonly summary: WorkflowTreeSummary;
  readonly defaultOpen: boolean;
}

export type WorkflowTreeLoopIteration = WorkflowTreeSectionNode | WorkflowTreeForkNode;

export interface WorkflowTreeLoopNode {
  readonly kind: "loop";
  readonly key: string;
  readonly base: string;
  readonly firstNumber: number;
  readonly lastNumber: number;
  readonly label: string;
  readonly iterations: ReadonlyArray<WorkflowTreeLoopIteration>;
  readonly summary: WorkflowTreeSummary;
  readonly defaultOpen: boolean;
}

export interface WorkflowTreeCycleRound {
  readonly number: number;
  /** Column-aligned cells matching `cycle.stageNames`; `null` when a stage did not run in that round. */
  readonly nodes: ReadonlyArray<WorkflowTreeNode | null>;
  readonly summary: WorkflowTreeSummary;
}

export interface WorkflowTreeCycleNode {
  readonly kind: "cycle";
  readonly key: string;
  readonly firstNumber: number;
  readonly lastNumber: number;
  readonly stageNames: ReadonlyArray<string>;
  readonly rounds: ReadonlyArray<WorkflowTreeCycleRound>;
  readonly summary: WorkflowTreeSummary;
  readonly defaultOpen: boolean;
}

export type WorkflowTreeNode =
  | WorkflowTreeStepNode
  | WorkflowTreeQuickNode
  | WorkflowTreeForkNode
  | WorkflowTreeSectionNode
  | WorkflowTreeLoopNode
  | WorkflowTreeCycleNode;

export interface WorkflowTreeLivePath {
  readonly segments: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  readonly target: WorkflowJumpTarget;
}

export interface WorkflowJumpTarget {
  readonly key: string;
  readonly beatName: string;
  readonly category: "running" | "asking" | "failed";
  readonly ancestorKeys: ReadonlyArray<string>;
}

export interface WorkflowRunTree {
  readonly nodes: ReadonlyArray<WorkflowTreeNode>;
  readonly jumps: ReadonlyArray<WorkflowJumpTarget>;
  readonly totalBeats: number;
  readonly hasFoldableGroups: boolean;
}

/** Whether a beat is a primary milestone rather than a quiet helper step. */
const isWorkflowMilestoneBeat = (beat: WorkflowBeat): boolean =>
  beat.kind === "agent" ||
  beat.kind === "ask" ||
  beat.kind === "run" ||
  beat.status === "failed" ||
  beat.attempts > 1;

/** Extracts the pool name from a bare or grouped `@pool:<name>(#<n>)?` step name. */
function extractWorkflowPoolName(raw: string): string | null {
  const parts = splitPathSegments(raw);
  const last = parts.at(-1);
  if (last === undefined) return null;
  const match = POOL_SEGMENT_RE.exec(last);
  return match?.[1] ?? null;
}

function splitPathSegments(raw: string): ReadonlyArray<string> {
  const rawParts = raw
    .split(SEGMENT_SPLIT_RE)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (rawParts.length <= 1) return rawParts.length === 0 ? [raw] : rawParts;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const segment of rawParts) {
    const lower = segment.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    deduped.push(segment);
  }
  return deduped;
}

function commonPrefixOf(paths: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> {
  if (paths.length === 0) return [];
  let prefix = paths[0]!;
  for (let i = 1; i < paths.length && prefix.length > 0; i++) {
    const candidate = paths[i]!;
    let match = 0;
    while (
      match < prefix.length &&
      match < candidate.length &&
      prefix[match]!.toLowerCase() === candidate[match]!.toLowerCase()
    ) {
      match += 1;
    }
    prefix = prefix.slice(0, match);
  }
  return prefix;
}

const isFloatingPoolName = (name: string): boolean => {
  const segments = splitPathSegments(name);
  return segments.length === 1 && POOL_SEGMENT_RE.test(segments[0]!);
};

const isQueueOnlyQuick = (row: WorkflowQuickSteps): boolean =>
  row.steps.length > 0 &&
  row.steps.every((step) => step.kind === "queue" || isFloatingPoolName(step.name));

interface WorkItem {
  readonly kind: "beat" | "quick" | "fork";
  readonly segments: ReadonlyArray<string>;
  readonly floatingPool: boolean;
  readonly beat?: WorkflowBeat;
  readonly quick?: WorkflowQuickSteps;
  readonly fork?: WorkflowTogether;
  readonly absorbedPoolQuickSteps?: ReadonlyArray<WorkflowStep>;
}

/** Splits quick step batches only when consecutive steps cross different top-level sections. */
function splitQuickByPath(row: WorkflowQuickSteps): ReadonlyArray<WorkflowQuickSteps> {
  if (row.steps.length <= 1) return [row];
  const chunks: Array<Array<WorkflowStep>> = [];
  let current: Array<WorkflowStep> = [];
  let currentRoot: string | null = null;
  for (const step of row.steps) {
    const segments = splitPathSegments(step.name);
    const root =
      segments.length >= 2
        ? segments[0]!.toLowerCase()
        : isFloatingPoolName(step.name)
          ? "\0pool"
          : "";
    if (current.length > 0 && root !== currentRoot) {
      chunks.push(current);
      current = [];
    }
    current.push(step);
    currentRoot = root;
  }
  if (current.length > 0) chunks.push(current);
  return chunks.map((steps) => ({
    kind: "quick" as const,
    steps,
    startMs: Date.parse(steps[0]!.startedAt),
    endMs: Date.parse(steps.at(-1)!.endedAt ?? steps.at(-1)!.startedAt),
  }));
}

function forkCommonSegments(fork: WorkflowTogether): ReadonlyArray<string> {
  const workPaths = fork.beats
    .filter((beat) => beat.kind !== "queue" && !isFloatingPoolName(beat.name))
    .map((beat) => splitPathSegments(beat.name));
  if (workPaths.length === 0) return [];
  const prefix = commonPrefixOf(workPaths);
  // Keep at least one distinguishing segment on each beat so a single-beat prefix does not consume its leaf.
  const minLen = Math.min(...workPaths.map((path) => path.length));
  return prefix.length >= minLen ? prefix.slice(0, Math.max(0, minLen - 1)) : prefix;
}

function toWorkItems(rows: ReadonlyArray<WorkflowFeedRow>): ReadonlyArray<WorkItem> {
  const raw: Array<WorkItem> = [];
  for (const row of rows) {
    if (row.kind === "quick") {
      for (const chunk of splitQuickByPath(row)) {
        const poolOnly = isQueueOnlyQuick(chunk);
        const nonPoolPaths = chunk.steps
          .filter((step) => !isFloatingPoolName(step.name))
          .map((step) => splitPathSegments(step.name));
        const segments =
          nonPoolPaths.length === 0
            ? splitPathSegments(chunk.steps[0]!.name)
            : nonPoolPaths.length === 1
              ? nonPoolPaths[0]!
              : [...commonPrefixOf(nonPoolPaths), chunk.steps[0]!.name];
        raw.push({
          kind: "quick",
          segments,
          floatingPool: poolOnly && nonPoolPaths.length === 0,
          quick: chunk,
        });
      }
      continue;
    }
    if (row.kind === "together") {
      raw.push({
        kind: "fork",
        segments: forkCommonSegments(row),
        floatingPool: false,
        fork: row,
      });
      continue;
    }
    const segments = splitPathSegments(row.name);
    raw.push({
      kind: "beat",
      segments,
      floatingPool: row.kind === "queue" && isFloatingPoolName(row.name),
      beat: row,
    });
  }

  // Absorb instant floating pool-grant quick batches sitting immediately before a parallel fork.
  const merged: Array<WorkItem> = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]!;
    const next = raw[i + 1];
    if (item.kind === "quick" && item.floatingPool && next?.kind === "fork" && item.quick) {
      raw[i + 1] = {
        ...next,
        absorbedPoolQuickSteps: [...(next.absorbedPoolQuickSteps ?? []), ...item.quick.steps],
      };
      continue;
    }
    merged.push(item);
  }

  // Floating bare `@pool:*` waits belong to the section of the step that immediately follows them.
  return merged.map((item, index) => {
    if (!item.floatingPool) return item;
    for (let nextIndex = index + 1; nextIndex < merged.length; nextIndex++) {
      const next = merged[nextIndex]!;
      if (next.floatingPool) continue;
      if (next.kind === "fork" && next.segments.length >= 1) {
        return { ...item, segments: [...next.segments, item.segments.at(-1)!] };
      }
      if (next.segments.length >= 2) {
        return { ...item, segments: [...next.segments.slice(0, -1), item.segments.at(-1)!] };
      }
      break;
    }
    return item;
  });
}

function emptySummary(): WorkflowTreeSummary {
  return {
    totalBeats: 0,
    agentCount: 0,
    childRunCount: 0,
    askCount: 0,
    stepCount: 0,
    waitCount: 0,
    retryCount: 0,
    runningCount: 0,
    workingCount: 0,
    askingCount: 0,
    failedCount: 0,
    waitedMs: 0,
    startMs: Number.POSITIVE_INFINITY,
    endMs: 0,
  };
}

function isAskingBeat(beat: WorkflowBeat, openQuestions: ReadonlySet<string>): boolean {
  return beat.status === "running" && (beat.kind === "ask" || openQuestions.has(beat.name));
}

function isWaitLikeKind(kind: WorkflowBeat["kind"]): boolean {
  return kind === "wait" || kind === "sleep" || kind === "queue";
}

function summarizeBeats(
  beats: ReadonlyArray<WorkflowBeat>,
  quickStepsCount: number,
  quickStartMs: number,
  quickEndMs: number,
  openQuestions: ReadonlySet<string>,
): WorkflowTreeSummary {
  let agentCount = 0;
  let childRunCount = 0;
  let askCount = 0;
  let stepCount = quickStepsCount;
  let waitCount = 0;
  let retryCount = 0;
  let runningCount = 0;
  let workingCount = 0;
  let askingCount = 0;
  let failedCount = 0;
  let waitedMs = 0;
  let startMs = quickStartMs;
  let endMs = quickEndMs;

  for (const beat of beats) {
    if (beat.startMs < startMs) startMs = beat.startMs;
    if (beat.endMs > endMs) endMs = beat.endMs;
    if (beat.attempts > 1) retryCount += beat.attempts - 1;
    if (beat.status === "failed") failedCount += 1;
    if (beat.status === "running") {
      runningCount += 1;
      if (isAskingBeat(beat, openQuestions)) askingCount += 1;
      else if (!isWaitLikeKind(beat.kind)) workingCount += 1;
    }
    switch (beat.kind) {
      case "agent":
        agentCount += 1;
        break;
      case "run":
        childRunCount += 1;
        break;
      case "ask":
        askCount += 1;
        break;
      case "queue":
      case "wait":
      case "sleep":
        waitCount += 1;
        waitedMs = Math.max(waitedMs, Math.max(0, beat.endMs - beat.startMs));
        break;
      case "step":
        stepCount += 1;
        break;
    }
  }

  return {
    totalBeats: beats.length,
    agentCount,
    childRunCount,
    askCount,
    stepCount,
    waitCount,
    retryCount,
    runningCount,
    workingCount,
    askingCount,
    failedCount,
    waitedMs,
    startMs: Number.isFinite(startMs) ? startMs : 0,
    endMs,
  };
}

function mergeSummaries(summaries: ReadonlyArray<WorkflowTreeSummary>): WorkflowTreeSummary {
  if (summaries.length === 0) return emptySummary();
  let totalBeats = 0;
  let agentCount = 0;
  let childRunCount = 0;
  let askCount = 0;
  let stepCount = 0;
  let waitCount = 0;
  let retryCount = 0;
  let runningCount = 0;
  let workingCount = 0;
  let askingCount = 0;
  let failedCount = 0;
  let waitedMs = 0;
  let startMs = Number.POSITIVE_INFINITY;
  let endMs = 0;

  for (const summary of summaries) {
    totalBeats += summary.totalBeats;
    agentCount += summary.agentCount;
    childRunCount += summary.childRunCount;
    askCount += summary.askCount;
    stepCount += summary.stepCount;
    waitCount += summary.waitCount;
    retryCount += summary.retryCount;
    runningCount += summary.runningCount;
    workingCount += summary.workingCount;
    askingCount += summary.askingCount;
    failedCount += summary.failedCount;
    waitedMs = Math.max(waitedMs, summary.waitedMs);
    if (summary.startMs > 0 && summary.startMs < startMs) startMs = summary.startMs;
    if (summary.endMs > endMs) endMs = summary.endMs;
  }

  return {
    totalBeats,
    agentCount,
    childRunCount,
    askCount,
    stepCount,
    waitCount,
    retryCount,
    runningCount,
    workingCount,
    askingCount,
    failedCount,
    waitedMs,
    startMs: Number.isFinite(startMs) ? startMs : 0,
    endMs,
  };
}

const hasAttention = (summary: WorkflowTreeSummary): boolean =>
  summary.runningCount > 0 || summary.askingCount > 0 || summary.failedCount > 0;

function nodeSummary(
  node: WorkflowTreeNode,
  openQuestions: ReadonlySet<string>,
): WorkflowTreeSummary {
  switch (node.kind) {
    case "section":
    case "loop":
    case "fork":
    case "cycle":
      return node.summary;
    case "quick":
      return summarizeBeats(
        [],
        node.row.steps.length,
        node.row.startMs,
        node.row.endMs,
        openQuestions,
      );
    case "step": {
      const helperBeats: Array<WorkflowBeat> = [];
      let quickCount = 0;
      let quickStart = Number.POSITIVE_INFINITY;
      let quickEnd = 0;
      for (const helper of node.helpers) {
        if (helper.kind === "quick") {
          quickCount += helper.steps.length;
          quickStart = Math.min(quickStart, helper.startMs);
          quickEnd = Math.max(quickEnd, helper.endMs);
        } else {
          helperBeats.push(helper);
        }
      }
      return summarizeBeats(
        [node.beat, ...helperBeats],
        quickCount,
        quickStart,
        quickEnd,
        openQuestions,
      );
    }
  }
}

function buildForkNode(
  item: WorkItem,
  ancestorPath: ReadonlyArray<string>,
  openQuestions: ReadonlySet<string>,
): WorkflowTreeForkNode {
  const fork = item.fork!;
  const queueBeats: Array<WorkflowBeat> = [];
  const workBeats: Array<WorkflowBeat> = [];
  for (const beat of fork.beats) {
    if (beat.kind === "queue" || isFloatingPoolName(beat.name)) queueBeats.push(beat);
    else workBeats.push(beat);
  }
  const activeWork = workBeats.length > 0 ? workBeats : queueBeats;
  const activeQueues = workBeats.length > 0 ? queueBeats : [];

  const poolGroups = new Map<string, Array<WorkflowBeat>>();
  for (const beat of activeQueues) {
    const pool = extractWorkflowPoolName(beat.name) ?? beat.detail ?? beat.name;
    const list = poolGroups.get(pool);
    if (list) list.push(beat);
    else poolGroups.set(pool, [beat]);
  }
  const waits: Array<WorkflowTreePoolWait> = [...poolGroups.entries()].map(([pool, beats]) => ({
    pool,
    beats,
    running: beats.some((beat) => beat.status === "running"),
    durationMs: Math.max(...beats.map((beat) => Math.max(0, beat.endMs - beat.startMs))),
  }));

  const workSegments = activeWork.map((beat) => splitPathSegments(beat.name));
  const rawCommon = commonPrefixOf(workSegments);
  const minSegmentLen = Math.min(...workSegments.map((segments) => segments.length));
  const common =
    rawCommon.length >= minSegmentLen
      ? rawCommon.slice(0, Math.max(0, minSegmentLen - 1))
      : rawCommon;

  // Group beats into lanes by their first differing segment after `common`.
  const laneMap = new Map<
    string,
    { label: string; beats: Array<{ beat: WorkflowBeat; rel: ReadonlyArray<string> }> }
  >();
  const laneOrder: Array<string> = [];
  for (let i = 0; i < activeWork.length; i++) {
    const beat = activeWork[i]!;
    const segments = workSegments[i]!;
    const rel = segments.slice(common.length);
    const label = rel[0] ?? segments.at(-1) ?? beat.name;
    const key = label.toLowerCase();
    const existing = laneMap.get(key);
    if (existing) {
      existing.beats.push({ beat, rel });
    } else {
      laneMap.set(key, { label, beats: [{ beat, rel }] });
      laneOrder.push(key);
    }
  }

  // Fallback pairing when authors omit the shared prefix on agents (e.g. `... · iOS · prepare` beside `iOS`).
  if (common.length === 0 && laneOrder.length > 1) {
    const singleMilestoneKeys = new Set<string>();
    for (const key of laneOrder) {
      const lane = laneMap.get(key)!;
      if (
        lane.beats.length === 1 &&
        lane.beats[0]!.rel.length === 1 &&
        isWorkflowMilestoneBeat(lane.beats[0]!.beat)
      ) {
        singleMilestoneKeys.add(key);
      }
    }
    if (singleMilestoneKeys.size > 0) {
      const removedKeys = new Set<string>();
      for (const key of laneOrder) {
        if (singleMilestoneKeys.has(key)) continue;
        const lane = laneMap.get(key);
        if (lane === undefined) continue;
        const allFinishedHelpers = lane.beats.every(
          ({ beat }) => !isWorkflowMilestoneBeat(beat) && beat.status === "completed",
        );
        if (!allFinishedHelpers) continue;
        const candidate = lane.beats[0]!.rel;
        if (candidate.length < 2) continue;
        const targetKey = candidate.at(-2)?.toLowerCase();
        if (targetKey !== undefined && singleMilestoneKeys.has(targetKey)) {
          const targetLane = laneMap.get(targetKey)!;
          targetLane.beats.unshift(...lane.beats);
          laneMap.delete(key);
          removedKeys.add(key);
        }
      }
      if (removedKeys.size > 0) {
        for (let idx = laneOrder.length - 1; idx >= 0; idx--) {
          if (removedKeys.has(laneOrder[idx]!)) laneOrder.splice(idx, 1);
        }
      }
    }
  }

  const lanes: Array<WorkflowTreeLane> = [];
  for (const laneKey of laneOrder) {
    const lane = laneMap.get(laneKey)!;
    const important = lane.beats.filter(
      ({ beat }) => isWorkflowMilestoneBeat(beat) || beat.status === "running",
    );
    const quietHelpers = lane.beats
      .filter(({ beat }) => !isWorkflowMilestoneBeat(beat) && beat.status !== "running")
      .map(({ beat }) => beat);

    if (important.length === 1) {
      const primary = important[0]!.beat;
      lanes.push({
        key: `step:${primary.name}`,
        label: lane.label,
        primary,
        helpers: quietHelpers,
        milestone: isWorkflowMilestoneBeat(primary),
      });
    } else if (important.length === 0) {
      const sorted = [...lane.beats].sort(
        (left, right) =>
          right.beat.endMs - right.beat.startMs - (left.beat.endMs - left.beat.startMs),
      );
      const primary = sorted[0]!.beat;
      const rest = lane.beats.filter(({ beat }) => beat !== primary).map(({ beat }) => beat);
      lanes.push({
        key: `step:${primary.name}`,
        label: lane.label,
        primary,
        helpers: rest,
        milestone: false,
      });
    } else {
      important.forEach(({ beat, rel }, index) => {
        const suffix = rel.slice(1).join(" · ");
        lanes.push({
          key: `step:${beat.name}`,
          label: suffix ? `${lane.label} · ${suffix}` : lane.label,
          primary: beat,
          helpers: index === 0 ? quietHelpers : [],
          milestone: isWorkflowMilestoneBeat(beat),
        });
      });
    }
  }

  const extraPrefix = common.slice(ancestorPath.length);
  const label = extraPrefix.length > 0 ? extraPrefix.join(" › ") : null;
  const absorbed = item.absorbedPoolQuickSteps ?? [];
  const absorbedStart =
    absorbed.length > 0 ? Date.parse(absorbed[0]!.startedAt) : Number.POSITIVE_INFINITY;
  const absorbedEnd =
    absorbed.length > 0 ? Date.parse(absorbed.at(-1)!.endedAt ?? absorbed.at(-1)!.startedAt) : 0;
  const summary = summarizeBeats(fork.beats, 0, absorbedStart, absorbedEnd, openQuestions);
  const pathKey = [...ancestorPath, label ?? activeWork[0]?.name ?? "parallel"].join("/");

  return {
    kind: "fork",
    key: `fork:${pathKey}`,
    label,
    lanes,
    waits,
    summary,
    defaultOpen: hasAttention(summary),
  };
}

function relativeLabel(segments: ReadonlyArray<string>, depth: number): string {
  const rest = segments.slice(depth);
  return rest.length > 0 ? rest.join(" · ") : (segments.at(-1) ?? "");
}

function numberedParts(label: string): { readonly base: string; readonly number: number } | null {
  const match = NUMBERED_LABEL_RE.exec(label);
  if (!match?.[1] || !match[2]) return null;
  const number = Number(match[2]);
  if (!Number.isSafeInteger(number)) return null;
  return { base: match[1].trim(), number };
}

function loopableLabel(node: WorkflowTreeNode): WorkflowTreeLoopIteration | null {
  if (node.kind === "section") return node;
  if (node.kind === "fork" && node.label !== null) return node;
  return null;
}

function compressLoops(
  nodes: ReadonlyArray<WorkflowTreeNode>,
  ancestorPath: ReadonlyArray<string>,
): ReadonlyArray<WorkflowTreeNode> {
  const result: Array<WorkflowTreeNode> = [];
  let i = 0;
  while (i < nodes.length) {
    const node = nodes[i]!;
    const iter = loopableLabel(node);
    const parsed = iter === null ? null : numberedParts(iter.label ?? "");
    if (iter === null || parsed === null) {
      result.push(node);
      i += 1;
      continue;
    }
    const run: Array<{ readonly item: WorkflowTreeLoopIteration; readonly number: number }> = [
      { item: iter, number: parsed.number },
    ];
    let j = i + 1;
    while (j < nodes.length) {
      const candidate = loopableLabel(nodes[j]!);
      const candidateParts = candidate === null ? null : numberedParts(candidate.label ?? "");
      if (
        candidate === null ||
        candidateParts === null ||
        candidateParts.base.toLowerCase() !== parsed.base.toLowerCase()
      ) {
        break;
      }
      run.push({ item: candidate, number: candidateParts.number });
      j += 1;
    }
    if (run.length < 2) {
      result.push(node);
      i += 1;
      continue;
    }

    // Fold contiguous finished iterations into `Base X–Y`; keep active/failed iterations open outside.
    let quietStart = 0;
    const flushQuiet = (end: number) => {
      const slice = run.slice(quietStart, end);
      if (slice.length === 0) return;
      if (slice.length === 1) {
        result.push(slice[0]!.item);
        return;
      }
      const first = slice[0]!;
      const last = slice.at(-1)!;
      const iterations = slice.map((entry) => entry.item);
      const summary = mergeSummaries(iterations.map((entry) => entry.summary));
      const keyPrefix = ancestorPath.length > 0 ? `${ancestorPath.join("/")}/` : "";
      result.push({
        kind: "loop",
        key: `loop:${keyPrefix}${parsed.base}:${first.item.label}`,
        base: parsed.base,
        firstNumber: first.number,
        lastNumber: last.number,
        label: `${parsed.base} ${first.number}–${last.number}`,
        iterations,
        summary,
        defaultOpen: false,
      });
    };

    for (let k = 0; k < run.length; k++) {
      if (hasAttention(run[k]!.item.summary)) {
        flushQuiet(k);
        result.push(run[k]!.item);
        quietStart = k + 1;
      }
    }
    flushQuiet(run.length);
    i = j;
  }
  return result;
}

function buildNodesAtDepth(
  items: ReadonlyArray<WorkItem>,
  ancestorPath: ReadonlyArray<string>,
  openQuestions: ReadonlySet<string>,
): ReadonlyArray<WorkflowTreeNode> {
  const depth = ancestorPath.length;
  const nodes: Array<WorkflowTreeNode> = [];
  let i = 0;

  while (i < items.length) {
    const item = items[i]!;
    const remaining = item.segments.slice(depth);
    const seg = remaining[0];
    const canStartSection =
      seg !== undefined &&
      ((item.kind === "fork" && remaining.length >= 1) ||
        (item.kind !== "fork" && remaining.length >= 2) ||
        (item.kind === "beat" && remaining.length === 1));

    if (canStartSection && seg !== undefined) {
      const segLower = seg.toLowerCase();
      let j = i + 1;
      while (j < items.length) {
        const nextRem = items[j]!.segments.slice(depth);
        if (nextRem[0]?.toLowerCase() !== segLower) break;
        j += 1;
      }
      const group = items.slice(i, j);
      const hasDeepItem = group.some((entry) =>
        entry.kind === "fork"
          ? entry.segments.length - depth >= 1
          : entry.segments.length - depth >= 2,
      );
      // Group when 2+ items share the prefix, or when a single item belongs to a numbered loop next to a sibling.
      const nextSiblingLabel = items[j]?.segments[depth];
      const prevNode = nodes.at(-1);
      const segNumbered = numberedParts(seg);
      const matchesAdjacentNumbered =
        segNumbered !== null &&
        ((prevNode?.kind === "section" &&
          numberedParts(prevNode.label)?.base.toLowerCase() === segNumbered.base.toLowerCase()) ||
          (nextSiblingLabel !== undefined &&
            numberedParts(nextSiblingLabel)?.base.toLowerCase() ===
              segNumbered.base.toLowerCase()));

      if (hasDeepItem && (group.length >= 2 || matchesAdjacentNumbered)) {
        const nextPath = [...ancestorPath, seg];
        // Check if this group is simply one milestone beat named `seg` plus finished helper steps under `seg · ...`.
        const exactMilestones = group.filter(
          (entry) =>
            entry.kind === "beat" &&
            entry.segments.length === depth + 1 &&
            isWorkflowMilestoneBeat(entry.beat!),
        );
        const others = group.filter((entry) => !exactMilestones.includes(entry));
        const allOthersQuietHelpers =
          exactMilestones.length === 1 &&
          others.length >= 1 &&
          others.every(
            (entry) =>
              (entry.kind === "quick" && entry.quick !== undefined) ||
              (entry.kind === "beat" &&
                entry.beat !== undefined &&
                !isWorkflowMilestoneBeat(entry.beat) &&
                entry.beat.status === "completed"),
          );

        if (allOthersQuietHelpers && !matchesAdjacentNumbered) {
          const primary = exactMilestones[0]!.beat!;
          const helpers: Array<WorkflowBeat | WorkflowQuickSteps> = [];
          for (const helper of others) {
            if (helper.kind === "beat" && helper.beat) helpers.push(helper.beat);
            else if (helper.kind === "quick" && helper.quick) helpers.push(helper.quick);
          }
          nodes.push({
            kind: "step",
            key: `step:${primary.name}`,
            label: seg,
            beat: primary,
            helpers,
            milestone: true,
          });
          i = j;
          continue;
        }

        const children = buildNodesAtDepth(group, nextPath, openQuestions);
        const compressedChildren = compressCycles(
          compressLoops(children, nextPath),
          nextPath,
          openQuestions,
        );

        // Collapse a section wrapping a single fork or single non-numbered section to avoid redundant stairs.
        if (compressedChildren.length === 1 && !matchesAdjacentNumbered) {
          const sole = compressedChildren[0]!;
          if (sole.kind === "fork") {
            const combinedLabel = sole.label === null ? seg : `${seg} › ${sole.label}`;
            nodes.push({
              ...sole,
              key: `fork:${nextPath.join("/")}`,
              label: combinedLabel,
            });
            i = j;
            continue;
          }
          if (sole.kind === "section" && numberedParts(sole.label) === null) {
            nodes.push({
              ...sole,
              key: `section:${nextPath.join("/")}/${sole.label}`,
              label: `${seg} › ${sole.label}`,
            });
            i = j;
            continue;
          }
        }

        const summary = mergeSummaries(
          compressedChildren.map((child) => nodeSummary(child, openQuestions)),
        );
        nodes.push({
          kind: "section",
          key: `section:${nextPath.join("/")}`,
          label: seg,
          children: compressedChildren,
          summary,
          defaultOpen: hasAttention(summary),
        });
        i = j;
        continue;
      }
    }

    // Emit single leaf item.
    if (item.kind === "fork") {
      nodes.push(buildForkNode(item, ancestorPath, openQuestions));
    } else if (item.kind === "quick" && item.quick !== undefined) {
      const stepLabels = item.quick.steps.map((step) => {
        const segs = splitPathSegments(step.name);
        return relativeLabel(segs, depth);
      });
      nodes.push({
        kind: "quick",
        key: `quick:${item.quick.steps[0]?.name ?? String(i)}`,
        row: item.quick,
        stepLabels,
      });
    } else if (item.beat !== undefined) {
      nodes.push({
        kind: "step",
        key: `step:${item.beat.name}`,
        label: relativeLabel(item.segments, depth),
        beat: item.beat,
        helpers: [],
        milestone: isWorkflowMilestoneBeat(item.beat),
      });
    }
    i += 1;
  }

  return nodes;
}

function nodeNumberedLabel(
  node: WorkflowTreeNode,
): { readonly base: string; readonly number: number } | null {
  switch (node.kind) {
    case "section":
    case "step": {
      const direct = numberedParts(node.label);
      if (direct !== null) return direct;
      const firstSegment = splitPathSegments(node.label)[0];
      return firstSegment === undefined ? null : numberedParts(firstSegment);
    }
    case "fork":
      return node.label === null ? null : numberedParts(node.label);
    case "quick":
      return node.stepLabels.length === 1 ? numberedParts(node.stepLabels[0]!) : null;
    default:
      return null;
  }
}

/**
 * Compresses consecutive multi-stage rounds sharing an incrementing integer suffix into a
 * structural cycle matrix. Optional stages may be skipped in a round (leaving a blank cell),
 * and an anonymous parallel fork immediately trailing a round attaches as that round's
 * parallel stage when followed by a higher-numbered round.
 */
function compressCycles(
  nodes: ReadonlyArray<WorkflowTreeNode>,
  ancestorPath: ReadonlyArray<string>,
  openQuestions: ReadonlySet<string>,
): ReadonlyArray<WorkflowTreeNode> {
  const result: Array<WorkflowTreeNode> = [];
  let i = 0;

  while (i < nodes.length) {
    const firstParsed = nodeNumberedLabel(nodes[i]!);
    if (firstParsed === null) {
      result.push(nodes[i]!);
      i += 1;
      continue;
    }

    interface DraftRound {
      readonly number: number;
      readonly stages: Map<string, WorkflowTreeNode>;
      readonly rawNodes: Array<WorkflowTreeNode>;
    }

    const stageLabels = new Map<string, string>();
    const stageOrder: Array<string> = [];
    const registerStage = (label: string): string => {
      const key = label.toLowerCase();
      if (!stageLabels.has(key)) {
        stageLabels.set(key, label);
        stageOrder.push(key);
      }
      return key;
    };

    const rounds: Array<DraftRound> = [
      {
        number: firstParsed.number,
        stages: new Map([[registerStage(firstParsed.base), nodes[i]!]]),
        rawNodes: [nodes[i]!],
      },
    ];
    let cursor = i + 1;

    while (cursor < nodes.length) {
      const candidate = nodes[cursor]!;
      const currentRound = rounds.at(-1)!;
      const parsed = nodeNumberedLabel(candidate);

      if (parsed !== null) {
        if (parsed.number === currentRound.number) {
          const key = parsed.base.toLowerCase();
          if (currentRound.stages.has(key) || stageOrder.length >= 6) break;
          registerStage(parsed.base);
          currentRound.stages.set(key, candidate);
          currentRound.rawNodes.push(candidate);
          cursor += 1;
          continue;
        }
        if (parsed.number > currentRound.number && parsed.number <= currentRound.number + 2) {
          const key = parsed.base.toLowerCase();
          if (!stageLabels.has(key) && stageOrder.length >= 6) break;
          registerStage(parsed.base);
          rounds.push({
            number: parsed.number,
            stages: new Map([[key, candidate]]),
            rawNodes: [candidate],
          });
          cursor += 1;
          continue;
        }
        break;
      }

      // Attach an anonymous parallel fork between numbered rounds to the round it trails.
      if (
        candidate.kind === "fork" &&
        candidate.label === null &&
        !currentRound.stages.has("parallel") &&
        stageOrder.length < 6
      ) {
        const nextNode = nodes[cursor + 1];
        const nextParsed = nextNode === undefined ? null : nodeNumberedLabel(nextNode);
        if (
          nextParsed !== null &&
          nextParsed.number > currentRound.number &&
          nextParsed.number <= currentRound.number + 2
        ) {
          registerStage("Parallel");
          currentRound.stages.set("parallel", candidate);
          currentRound.rawNodes.push(candidate);
          cursor += 1;
          continue;
        }
      }

      break;
    }

    // Single-stage numbered sequences stay with compressLoops; require >= 2 rounds and >= 2 stages.
    if (rounds.length < 2 || stageOrder.length < 2) {
      result.push(nodes[i]!);
      i += 1;
      continue;
    }

    // Place any attached anonymous Parallel column last so named stages stay in natural order.
    const orderedKeys = stageOrder.includes("parallel")
      ? [...stageOrder.filter((key) => key !== "parallel"), "parallel"]
      : stageOrder;
    const stageNames = orderedKeys.map((key) => stageLabels.get(key)!);

    const finalizedRounds: Array<{
      readonly round: WorkflowTreeCycleRound;
      readonly rawNodes: ReadonlyArray<WorkflowTreeNode>;
    }> = rounds.map((draft) => ({
      round: {
        number: draft.number,
        nodes: orderedKeys.map((key) => draft.stages.get(key) ?? null),
        summary: mergeSummaries(draft.rawNodes.map((node) => nodeSummary(node, openQuestions))),
      },
      rawNodes: draft.rawNodes,
    }));

    let quietStart = 0;
    const flushQuiet = (end: number) => {
      const slice = finalizedRounds.slice(quietStart, end);
      if (slice.length === 0) return;
      if (slice.length === 1) {
        result.push(...slice[0]!.rawNodes);
        return;
      }
      const first = slice[0]!.round;
      const last = slice.at(-1)!.round;
      const keyPrefix = ancestorPath.length > 0 ? `${ancestorPath.join("/")}/` : "";
      result.push({
        kind: "cycle",
        key: `cycle:${keyPrefix}${stageNames.join("+")}:${first.number}`,
        firstNumber: first.number,
        lastNumber: last.number,
        stageNames,
        rounds: slice.map((entry) => entry.round),
        summary: mergeSummaries(slice.map((entry) => entry.round.summary)),
        defaultOpen: slice.length <= 6,
      });
    };

    for (let r = 0; r < finalizedRounds.length; r++) {
      if (hasAttention(finalizedRounds[r]!.round.summary)) {
        flushQuiet(r);
        result.push(...finalizedRounds[r]!.rawNodes);
        quietStart = r + 1;
      }
    }
    flushQuiet(finalizedRounds.length);
    i = cursor;
  }

  return result;
}

function dedupeTreeKeys(
  nodes: ReadonlyArray<WorkflowTreeNode>,
  seen = new Map<string, number>(),
): ReadonlyArray<WorkflowTreeNode> {
  const unique = (base: string): string => {
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count + 1}`;
  };
  return nodes.map((node): WorkflowTreeNode => {
    const key = unique(node.key);
    switch (node.kind) {
      case "section":
        return { ...node, key, children: dedupeTreeKeys(node.children, seen) };
      case "loop":
        return {
          ...node,
          key,
          iterations: dedupeTreeKeys(
            node.iterations,
            seen,
          ) as ReadonlyArray<WorkflowTreeLoopIteration>,
        };
      case "cycle":
        return {
          ...node,
          key,
          rounds: node.rounds.map((round) => ({
            ...round,
            nodes: round.nodes.map((cell) =>
              cell === null ? null : dedupeTreeKeys([cell], seen)[0]!,
            ),
          })),
        };
      default:
        return key === node.key ? node : { ...node, key };
    }
  });
}

/**
 * Turns a flat workflow feed into a collapsible tree of shared-prefix sections, compressed
 * numbered loops, and parallel branch lanes. Finished past sections fold by default; active,
 * asking, and failed paths stay open.
 */
export function buildWorkflowRunTree(input: {
  readonly rows: ReadonlyArray<WorkflowFeedRow>;
  readonly openQuestions?: ReadonlyArray<string>;
}): WorkflowRunTree {
  const openQuestions = new Set(input.openQuestions ?? []);
  const workItems = toWorkItems(input.rows);
  const rawNodes = dedupeTreeKeys(
    compressCycles(
      compressLoops(buildNodesAtDepth(workItems, [], openQuestions), []),
      [],
      openQuestions,
    ),
  );

  // If the entire run sits under a single top-level wrapper, open that outer shell so the user sees its contents.
  const nodes: ReadonlyArray<WorkflowTreeNode> =
    rawNodes.length === 1 &&
    (rawNodes[0]!.kind === "section" ||
      rawNodes[0]!.kind === "loop" ||
      rawNodes[0]!.kind === "fork")
      ? [{ ...rawNodes[0]!, defaultOpen: true }]
      : rawNodes;

  const jumps: Array<WorkflowJumpTarget> = [];
  let totalBeats = 0;
  let hasFoldableGroups = false;

  const recordBeat = (beat: WorkflowBeat, ancestors: ReadonlyArray<string>) => {
    totalBeats += 1;
    if (beat.status === "failed") {
      jumps.push({
        key: `step:${beat.name}`,
        beatName: beat.name,
        category: "failed",
        ancestorKeys: ancestors,
      });
    } else if (isAskingBeat(beat, openQuestions)) {
      jumps.push({
        key: `step:${beat.name}`,
        beatName: beat.name,
        category: "asking",
        ancestorKeys: ancestors,
      });
    } else if (beat.status === "running") {
      jumps.push({
        key: `step:${beat.name}`,
        beatName: beat.name,
        category: "running",
        ancestorKeys: ancestors,
      });
    }
  };

  const walk = (list: ReadonlyArray<WorkflowTreeNode>, ancestors: ReadonlyArray<string>) => {
    for (const node of list) {
      switch (node.kind) {
        case "step":
          recordBeat(node.beat, ancestors);
          for (const helper of node.helpers) {
            if (helper.kind !== "quick") recordBeat(helper, [...ancestors, node.key]);
          }
          break;
        case "quick":
          break;
        case "fork":
          hasFoldableGroups = true;
          for (const wait of node.waits) {
            for (const beat of wait.beats) recordBeat(beat, [...ancestors, node.key]);
          }
          for (const lane of node.lanes) {
            recordBeat(lane.primary, [...ancestors, node.key]);
            for (const helper of lane.helpers) {
              if (helper.kind !== "quick") recordBeat(helper, [...ancestors, node.key, lane.key]);
            }
          }
          break;
        case "section":
          hasFoldableGroups = true;
          walk(node.children, [...ancestors, node.key]);
          break;
        case "loop":
          hasFoldableGroups = true;
          walk(node.iterations, [...ancestors, node.key]);
          break;
        case "cycle":
          hasFoldableGroups = true;
          for (const round of node.rounds) {
            walk(
              round.nodes.filter((cell): cell is WorkflowTreeNode => cell !== null),
              [...ancestors, node.key],
            );
          }
          break;
      }
    }
  };

  walk(nodes, []);
  return { nodes, jumps, totalBeats, hasFoldableGroups };
}

/** Finds the enclosing collapsible ancestor keys for a given step or quick key. */
export function workflowTreeAncestorsOf(
  tree: WorkflowRunTree,
  targetKey: string,
): ReadonlyArray<string> {
  const search = (
    list: ReadonlyArray<WorkflowTreeNode>,
    ancestors: ReadonlyArray<string>,
  ): ReadonlyArray<string> | null => {
    for (const node of list) {
      if (node.key === targetKey) return ancestors;
      if (node.kind === "step") {
        for (const helper of node.helpers) {
          const helperKey =
            helper.kind === "quick" ? `quick:${helper.steps[0]?.name}` : `step:${helper.name}`;
          if (helperKey === targetKey) return [...ancestors, node.key];
        }
      } else if (node.kind === "fork") {
        for (const lane of node.lanes) {
          if (lane.key === targetKey) return [...ancestors, node.key];
          for (const helper of lane.helpers) {
            const helperKey =
              helper.kind === "quick" ? `quick:${helper.steps[0]?.name}` : `step:${helper.name}`;
            if (helperKey === targetKey) return [...ancestors, node.key, lane.key];
          }
        }
        for (const wait of node.waits) {
          if (wait.beats.some((beat) => `step:${beat.name}` === targetKey)) {
            return [...ancestors, node.key];
          }
        }
      } else if (node.kind === "section") {
        const found = search(node.children, [...ancestors, node.key]);
        if (found !== null) return found;
      } else if (node.kind === "loop") {
        const found = search(node.iterations, [...ancestors, node.key]);
        if (found !== null) return found;
      } else if (node.kind === "cycle") {
        for (const round of node.rounds) {
          const found = search(
            round.nodes.filter((cell): cell is WorkflowTreeNode => cell !== null),
            [...ancestors, node.key],
          );
          if (found !== null) return found;
        }
      }
    }
    return null;
  };
  return search(tree.nodes, []) ?? [];
}

/**
 * Resolves the highest-priority active path in the tree (asking -> failed -> running) as
 * clickable breadcrumb segments for the run header.
 */
export function workflowTreeLivePath(tree: WorkflowRunTree): WorkflowTreeLivePath | null {
  const target =
    tree.jumps.find((jump) => jump.category === "asking") ??
    tree.jumps.find((jump) => jump.category === "failed") ??
    tree.jumps.find((jump) => jump.category === "running");
  if (target === undefined) return null;

  const labels = new Map<string, string>();
  const indexLabels = (list: ReadonlyArray<WorkflowTreeNode>) => {
    for (const node of list) {
      switch (node.kind) {
        case "section":
          labels.set(node.key, node.label);
          indexLabels(node.children);
          break;
        case "loop":
          labels.set(node.key, node.label);
          indexLabels(node.iterations);
          break;
        case "cycle":
          labels.set(node.key, `${node.firstNumber}–${node.lastNumber}`);
          for (const round of node.rounds) {
            indexLabels(round.nodes.filter((cell): cell is WorkflowTreeNode => cell !== null));
          }
          break;
        case "fork":
          if (node.label !== null) labels.set(node.key, node.label);
          for (const lane of node.lanes) labels.set(lane.key, lane.label);
          break;
        case "step":
          labels.set(node.key, node.label);
          break;
        case "quick":
          break;
      }
    }
  };
  indexLabels(tree.nodes);

  const segments: Array<{ readonly key: string; readonly label: string }> = [];
  for (const ancestorKey of target.ancestorKeys) {
    const label = labels.get(ancestorKey);
    if (label !== undefined) segments.push({ key: ancestorKey, label });
  }
  const leafLabel = labels.get(target.key) ?? target.beatName;
  segments.push({ key: target.key, label: leafLabel });
  return { segments, target };
}

/** Concise folded summary line for a section, loop, or parallel fork. */
export function workflowTreeSummaryLine(
  summary: WorkflowTreeSummary,
  resolve: M = mFallback,
  locale?: string,
): string {
  const pieces: Array<string> = [];
  if (summary.agentCount > 0) {
    pieces.push(
      resolve(
        msg`${plural(
          { count: summary.agentCount },
          {
            one: part`${{ count: summary.agentCount }} agent`,
            other: part`${{ count: summary.agentCount }} agents`,
          },
        )}`,
      ),
    );
  }
  if (summary.childRunCount > 0) {
    pieces.push(
      resolve(
        msg`${plural(
          { count: summary.childRunCount },
          {
            one: part`${{ count: summary.childRunCount }} run`,
            other: part`${{ count: summary.childRunCount }} runs`,
          },
        )}`,
      ),
    );
  }
  if (summary.askCount > 0 && summary.askingCount === 0) {
    pieces.push(
      resolve(
        msg`${plural(
          { count: summary.askCount },
          {
            one: part`${{ count: summary.askCount }} ask`,
            other: part`${{ count: summary.askCount }} asks`,
          },
        )}`,
      ),
    );
  }
  if (pieces.length === 0) {
    if (summary.waitCount > 0 && summary.stepCount === 0) {
      pieces.push(
        resolve(
          msg`${plural(
            { count: summary.waitCount },
            {
              one: part`${{ count: summary.waitCount }} wait`,
              other: part`${{ count: summary.waitCount }} waits`,
            },
          )}`,
        ),
      );
    } else if (summary.stepCount + summary.waitCount > 0) {
      const count = summary.stepCount + summary.waitCount;
      pieces.push(
        resolve(
          msg`${plural(
            { count },
            {
              one: part`${{ count }} step`,
              other: part`${{ count }} steps`,
            },
          )}`,
        ),
      );
    }
  }
  if (summary.retryCount > 0) {
    pieces.push(
      resolve(
        msg`${plural(
          { count: summary.retryCount },
          {
            one: part`${{ count: summary.retryCount }} retry`,
            other: part`${{ count: summary.retryCount }} retries`,
          },
        )}`,
      ),
    );
  }
  if (
    summary.waitedMs >= 60_000 &&
    !(summary.agentCount === 0 && summary.childRunCount === 0 && summary.stepCount === 0)
  ) {
    pieces.push(
      resolve(msg`waited ${{ duration: workflowStepTime(summary.waitedMs, resolve, locale) }}`),
    );
  }
  return pieces.join(" · ");
}
