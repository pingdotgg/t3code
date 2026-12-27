// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { VcsWorktreeEntry, VcsListWorktreesInput } from "@t3tools/contracts/git";
import { msg } from "gt-i18n";

export interface StorageWorktree {
  readonly project: string;
  readonly mount: string | null;
  readonly workspaceRoot: string;
  readonly input: VcsListWorktreesInput;
  readonly entry: VcsWorktreeEntry;
  readonly path: string;
  readonly bytes: number | null;
}

export const STORAGE_RING_ORDER = ["running", "safe", "unsaved", "idle"] as const;
export const storageTones = {
  running: { label: msg("Running"), color: "#3b82f6" },
  safe: { label: msg("Safe to clean"), color: "#10b981" },
  unsaved: { label: msg("Unsaved"), color: "#f59e0b" },
  idle: { label: msg("Idle"), color: "#94a3b8" },
};

export type StorageTone = "running" | "safe" | "unsaved" | "idle";

export interface StorageGraphPlacement {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly labelWidth: number;
  readonly labelAbove: boolean;
  readonly labelShift: number;
}

export interface StorageGraphBubble extends StorageGraphPlacement {
  readonly id: string;
  readonly hubId: string | null;
  readonly tone: StorageTone;
  readonly bytes: number;
  readonly worktrees: ReadonlyArray<StorageWorktree>;
  readonly labelled: boolean;
}

export interface StorageGraphHub {
  readonly id: string;
  readonly projects: ReadonlyArray<string>;
  readonly roots: ReadonlyArray<string>;
  readonly x: number;
  readonly y: number;
  readonly width: number;
}

export interface StorageGraphCore {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

export interface StorageGraphLayout {
  readonly core: StorageGraphCore;
  readonly hubs: ReadonlyArray<StorageGraphHub>;
  readonly bubbles: ReadonlyArray<StorageGraphBubble>;
  readonly packed: boolean;
}

export interface StorageGraphCanvas {
  readonly width: number;
  readonly height: number;
  readonly zoomed?: boolean;
}

export interface StorageGraphInput extends StorageGraphCanvas {
  readonly worktrees: ReadonlyArray<StorageWorktree>;
  readonly runningPaths: ReadonlySet<string>;
}

export const STORAGE_GRAPH_MIN_WIDTH = 800;
export const STORAGE_GRAPH_HEIGHT = 540;
export const STORAGE_GRAPH_HUB_HEIGHT = 32;

const HUB_LIMITS = [5, 4, 3, 2];
const MAX_BUBBLES = 22;
const MAX_BUBBLES_PER_HUB = 8;
const RUNNING_LIMITS = [6, 0];
const AREA_PER_BUBBLE = 34_000;
const MIN_RADIUS = 21;
const MAX_RADIUS = 46;
const MAX_GROUP_RADIUS = 58;
const LABEL_GAP = 6;
const LABEL_LINE_HEIGHT = 17;
const LABEL_WIDTH = 112;
const RUNNING_LABEL_WIDTH = 140;
const RUNNING_HALO = 9;
const HUB_MAX_WIDTH = 200;
const NODE_GAP = 12;
const EDGE_GAP = 14;
const ACTION_BAR = { width: 360, height: 72 };
export const STORAGE_GRAPH_PATH_BAR = { width: 380, height: 48 };

export function storageTone(
  worktree: StorageWorktree,
  runningPaths: ReadonlySet<string>,
): StorageTone {
  if (runningPaths.has(worktree.path)) return "running";
  const { entry } = worktree;
  if (entry.dirty || entry.blockedReason === "dirty") return "unsaved";
  if (
    entry.merged &&
    entry.dirty === false &&
    !entry.main &&
    entry.path !== worktree.workspaceRoot &&
    !entry.locked &&
    !entry.prunable &&
    entry.threadCount === 0 &&
    !entry.blockedReason &&
    entry.head &&
    entry.branch &&
    worktree.input.baseBranch
  )
    return "safe";
  return "idle";
}

const sumBytes = (worktrees: ReadonlyArray<StorageWorktree>) =>
  worktrees.reduce((total, worktree) => total + (worktree.bytes ?? 0), 0);

interface HubDraft {
  readonly id: string;
  readonly projects: ReadonlyArray<string>;
  readonly worktrees: ReadonlyArray<StorageWorktree>;
}

interface NodeDraft {
  readonly id: string;
  readonly hubId: string;
  readonly bytes: number;
  readonly running: boolean;
  readonly grouped: boolean;
}

export interface BubbleDraft extends NodeDraft {
  readonly tone: StorageTone;
  readonly worktrees: ReadonlyArray<StorageWorktree>;
}

export function draftBubble(
  id: string,
  hubId: string,
  worktrees: ReadonlyArray<StorageWorktree>,
  runningPaths: ReadonlySet<string>,
): BubbleDraft {
  const tones = new Set(worktrees.map((worktree) => storageTone(worktree, runningPaths)));
  const tone = tones.has("running") ? "running" : tones.size === 1 ? [...tones][0]! : "idle";
  return {
    id,
    hubId,
    tone,
    worktrees,
    bytes: sumBytes(worktrees),
    running: tone === "running",
    grouped: worktrees.length > 1,
  };
}

export function rankStorageWorktrees(
  worktrees: ReadonlyArray<StorageWorktree>,
  runningPaths: ReadonlySet<string>,
): ReadonlyArray<StorageWorktree> {
  return [...worktrees].sort(
    (left, right) =>
      Number(runningPaths.has(right.path)) - Number(runningPaths.has(left.path)) ||
      (right.bytes ?? 0) - (left.bytes ?? 0) ||
      left.path.localeCompare(right.path),
  );
}

function groupByProject(
  worktrees: ReadonlyArray<StorageWorktree>,
  maxHubs: number,
): ReadonlyArray<HubDraft> {
  const byRoot = new Map<string, StorageWorktree[]>();
  for (const worktree of worktrees) {
    const group = byRoot.get(worktree.workspaceRoot);
    if (group) group.push(worktree);
    else byRoot.set(worktree.workspaceRoot, [worktree]);
  }
  // Ordered by count, not size: sizes arrive during a scan and would keep moving the projects around.
  const hubs = [...byRoot]
    .map(([id, group]) => ({ id, projects: [group[0]!.project], worktrees: group }))
    .sort(
      (left, right) =>
        right.worktrees.length - left.worktrees.length || left.id.localeCompare(right.id),
    );
  if (hubs.length <= maxHubs) return hubs;
  const rest = hubs.slice(maxHubs - 1);
  return [
    ...hubs.slice(0, maxHubs - 1),
    {
      id: "other-projects",
      projects: rest.flatMap((hub) => hub.projects),
      worktrees: rest.flatMap((hub) => hub.worktrees),
    },
  ];
}

const GROUPINGS: ReadonlyArray<(tone: StorageTone) => string> = [
  (tone) => tone,
  (tone) => (tone === "safe" ? tone : "kept"),
  () => "rest",
];

function chooseBubbles(
  hubs: ReadonlyArray<HubDraft>,
  runningPaths: ReadonlySet<string>,
  capacity: number,
  groupKey: (tone: StorageTone) => string,
  runningLimit: number,
): ReadonlyArray<BubbleDraft> {
  const isRunning = (worktree: StorageWorktree) => runningPaths.has(worktree.path);
  const ranked = (worktrees: ReadonlyArray<StorageWorktree>) =>
    rankStorageWorktrees(worktrees, runningPaths);
  const hubOf = new Map(
    hubs.flatMap((hub) => hub.worktrees.map((worktree) => [worktree.path, hub.id] as const)),
  );
  const perHub = hubs.length > 1 ? MAX_BUBBLES_PER_HUB : capacity;
  const everyWorktree = ranked(hubs.flatMap((hub) => hub.worktrees));
  const shown = new Set([
    ...hubs.map((hub) => ranked(hub.worktrees)[0]!.path),
    ...everyWorktree
      .filter(isRunning)
      .slice(0, runningLimit)
      .map((worktree) => worktree.path),
  ]);
  const shownPerHub = new Map(
    hubs.map((hub) => [hub.id, hub.worktrees.filter(({ path }) => shown.has(path)).length]),
  );
  for (const worktree of everyWorktree) {
    if (shown.size >= capacity) break;
    const hubId = hubOf.get(worktree.path)!;
    const count = shownPerHub.get(hubId)!;
    if (shown.has(worktree.path) || count >= perHub) continue;
    shown.add(worktree.path);
    shownPerHub.set(hubId, count + 1);
  }

  return hubs.flatMap((hub) => {
    const single = (worktree: StorageWorktree) =>
      draftBubble(worktree.path, hub.id, [worktree], runningPaths);
    const rest = new Map<string, StorageWorktree[]>();
    for (const worktree of hub.worktrees) {
      if (shown.has(worktree.path)) continue;
      const key = groupKey(storageTone(worktree, runningPaths));
      const group = rest.get(key);
      if (group) group.push(worktree);
      else rest.set(key, [worktree]);
    }
    const groups = [...rest].map(([key, worktrees]) =>
      worktrees.length === 1
        ? single(worktrees[0]!)
        : draftBubble(`${hub.id}:${key}`, hub.id, worktrees, runningPaths),
    );
    return [
      ...hub.worktrees.filter((worktree) => shown.has(worktree.path)).map(single),
      ...groups,
    ].sort((left, right) => left.id.localeCompare(right.id));
  });
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

interface Link {
  readonly from: Point;
  readonly to: Point;
}

const boxAround = ({ x, y }: Point, halfWidth: number, halfHeight: number): Box => ({
  left: x - halfWidth,
  top: y - halfHeight,
  right: x + halfWidth,
  bottom: y + halfHeight,
});

export const overlaps = (left: Box, right: Box, gap: number) =>
  left.left < right.right + gap &&
  right.left < left.right + gap &&
  left.top < right.bottom + gap &&
  right.top < left.bottom + gap;

function crosses({ from, to }: Link, box: Box): boolean {
  let enter = 0;
  let leave = 1;
  for (const [origin, delta, low, high] of [
    [from.x, to.x - from.x, box.left, box.right],
    [from.y, to.y - from.y, box.top, box.bottom],
  ] as const) {
    if (delta === 0) {
      if (origin < low || origin > high) return false;
      continue;
    }
    const first = (low - origin) / delta;
    const second = (high - origin) / delta;
    enter = Math.max(enter, Math.min(first, second));
    leave = Math.min(leave, Math.max(first, second));
  }
  return enter < leave;
}

const angleBetween = (left: number, right: number) => {
  const difference = Math.abs(left - right) % (Math.PI * 2);
  return difference > Math.PI ? Math.PI * 2 - difference : difference;
};

const ANGLE_STEPS = 60;
const REACH_STEPS = 12;
const REACH_STEP = 20;
const LINK_UNDER_BOX_COST = 400;
const BOX_OVER_LINK_COST = 180;
const CROWDING_COST = 70;
const CROWDING_ANGLE = Math.PI / 4.5;
const TOWARDS_CORE_COST = 60;

export const storageCore = ({ width, height }: StorageGraphCanvas): StorageGraphCore => ({
  x: width / 2,
  y: height / 2 - ACTION_BAR.height / 4,
  radius: Math.min(98, height * 0.155),
});

export const reservedStorageBoxes = ({
  width,
  height,
  zoomed,
}: StorageGraphCanvas): ReadonlyArray<Box> => [
  boxAround(
    { x: width / 2, y: height - ACTION_BAR.height / 2 },
    ACTION_BAR.width / 2,
    ACTION_BAR.height / 2,
  ),
  ...(zoomed
    ? [
        {
          left: 0,
          top: 0,
          right: STORAGE_GRAPH_PATH_BAR.width,
          bottom: STORAGE_GRAPH_PATH_BAR.height,
        },
      ]
    : []),
];

function placeHubs(
  hubs: ReadonlyArray<HubDraft>,
  { width, height, zoomed }: StorageGraphCanvas,
): ReadonlyArray<Point> {
  const canvasTop = zoomed ? STORAGE_GRAPH_PATH_BAR.height : 0;
  const weights = hubs.map((hub) => Math.min(hub.worktrees.length, MAX_BUBBLES_PER_HUB) + 1);
  const heaviestFirst = hubs
    .map((_, index) => index)
    .sort((left, right) => weights[right]! - weights[left]! || left - right);
  const left = { x: width * 0.235, load: 0, hubs: [] as number[] };
  const right = { x: width * 0.765, load: 0, hubs: [] as number[] };
  for (const index of heaviestFirst) {
    const side = left.load <= right.load ? left : right;
    side.hubs.push(index);
    side.load += weights[index]!;
  }
  const points: Point[] = [];
  for (const side of [left, right]) {
    let top = 0;
    for (const index of side.hubs) {
      const share = weights[index]! / side.load;
      points[index] = { x: side.x, y: canvasTop + (top + share / 2) * (height - canvasTop) };
      top += share;
    }
  }
  return points;
}

function place<Draft extends NodeDraft>(
  canvas: StorageGraphCanvas,
  hubs: ReadonlyArray<HubDraft>,
  drafts: ReadonlyArray<Draft>,
  radiusScale: number,
  maxCost: number,
): {
  readonly core: StorageGraphCore;
  readonly hubPoints: ReadonlyArray<Point>;
  readonly nodes: ReadonlyArray<Draft & StorageGraphPlacement>;
} | null {
  const { width, height } = canvas;
  const core = storageCore(canvas);
  const drawsHubs = hubs.length > 1;
  const hubPoints = drawsHubs ? placeHubs(hubs, canvas) : [];

  const singleBytes = drafts.filter((draft) => !draft.grouped).map((draft) => draft.bytes);
  const perRootByte = (radiusScale * MAX_RADIUS) / Math.sqrt(Math.max(1, ...singleBytes));

  const boxes: Box[] = [
    boxAround(core, core.radius + 6, core.radius + 6),
    ...hubPoints.map((point, index) =>
      boxAround(point, hubWidth(hubs[index]!) / 2, STORAGE_GRAPH_HUB_HEIGHT / 2),
    ),
    ...reservedStorageBoxes(canvas),
  ];
  const links: Link[] = hubPoints.map((point) => ({ from: core, to: point }));
  const placed = new Map<string, Draft & StorageGraphPlacement>();
  const anglesByHub = new Map<string, number[]>();

  const placingOrder = [...drafts].sort(
    (left, right) =>
      Number(right.running) - Number(left.running) ||
      right.bytes - left.bytes ||
      left.id.localeCompare(right.id),
  );
  for (const draft of placingOrder) {
    const hubIndex = hubs.findIndex((hub) => hub.id === draft.hubId);
    const anchor = drawsHubs ? hubPoints[hubIndex]! : core;
    const anchorBox = drawsHubs ? 1 + hubIndex : 0;
    const { bytes, running } = draft;
    const halo = running ? RUNNING_HALO : 0;
    const maxRadius = (draft.grouped ? MAX_GROUP_RADIUS : MAX_RADIUS) * radiusScale;
    const radius = Math.max(MIN_RADIUS, Math.min(maxRadius, perRootByte * Math.sqrt(bytes)));
    const labelWidth = running ? RUNNING_LABEL_WIDTH : LABEL_WIDTH;
    const labelled = radius + halo + LABEL_GAP + LABEL_LINE_HEIGHT * (running ? 2 : 1);
    const halfWidth = Math.max(radius + halo, labelWidth / 2);
    const siblingAngles = anglesByHub.get(draft.hubId) ?? [];
    const towardsCore = Math.atan2(core.y - anchor.y, core.x - anchor.x);
    const nearest = (drawsHubs ? 70 : core.radius + 42) + halo + radius;

    let best: { cost: number; point: Point; box: Box; angle: number; labelAbove: boolean } | null =
      null;
    for (let angleStep = 0; angleStep < ANGLE_STEPS; angleStep += 1) {
      const angle = (angleStep / ANGLE_STEPS) * Math.PI * 2;
      const crowding = siblingAngles.reduce(
        (cost, sibling) =>
          cost + CROWDING_COST * Math.max(0, 1 - angleBetween(angle, sibling) / CROWDING_ANGLE),
        drawsHubs && angleBetween(angle, towardsCore) < Math.PI / 5 ? TOWARDS_CORE_COST : 0,
      );
      const labelAbove = Math.sin(angle) < -0.2;
      for (let reachStep = 0; reachStep < REACH_STEPS; reachStep += 1) {
        const extraReach = reachStep * REACH_STEP;
        if (best !== null && crowding + extraReach >= best.cost) break;
        const point = {
          x: anchor.x + Math.cos(angle) * (nearest + extraReach),
          y: anchor.y + Math.sin(angle) * (nearest + extraReach),
        };
        const box: Box = {
          left: point.x - halfWidth,
          right: point.x + halfWidth,
          top: point.y - (labelAbove ? labelled : radius + halo),
          bottom: point.y + (labelAbove ? radius + halo : labelled),
        };
        if (
          box.left < EDGE_GAP ||
          box.top < EDGE_GAP ||
          box.right > width - EDGE_GAP ||
          box.bottom > height - EDGE_GAP ||
          boxes.some((other) => overlaps(box, other, NODE_GAP))
        ) {
          continue;
        }
        const link = { from: anchor, to: point };
        if (drawsHubs && crosses(link, boxes[0]!)) continue;
        const cost =
          crowding +
          extraReach +
          LINK_UNDER_BOX_COST *
            boxes.filter((other, index) => index !== anchorBox && crosses(link, other)).length +
          BOX_OVER_LINK_COST * links.filter((other) => crosses(other, box)).length;
        if (best === null || cost < best.cost) best = { cost, point, box, angle, labelAbove };
      }
    }
    if (best === null || best.cost > maxCost) return null;
    boxes.push(best.box);
    links.push({ from: anchor, to: best.point });
    anglesByHub.set(draft.hubId, [...siblingAngles, best.angle]);
    placed.set(draft.id, {
      ...draft,
      ...best.point,
      radius,
      labelWidth,
      labelAbove: best.labelAbove,
      labelShift: 0,
    });
  }

  return { core, hubPoints, nodes: drafts.map((draft) => placed.get(draft.id)!) };
}

function hubWidth(hub: HubDraft): number {
  const label = hub.projects.length > 1 ? 16 : hub.projects[0]!.length;
  return Math.min(HUB_MAX_WIDTH, 96 + label * 7);
}

const RADIUS_SCALES = [1, 0.8, 0.62];
const ZOOMED_RADIUS_SCALES = [1.8, 1.5, 1.25, ...RADIUS_SCALES];
/** Tidy first: a link hidden under another bubble is only accepted once fewer bubbles cannot avoid it. */
const COST_LIMITS = [LINK_UNDER_BOX_COST - 1, Number.POSITIVE_INFINITY];

function* layoutAttempts() {
  for (const runningLimit of RUNNING_LIMITS) {
    for (const maxHubs of HUB_LIMITS) {
      for (const maxCost of COST_LIMITS) {
        for (const groupKey of GROUPINGS) yield { runningLimit, maxHubs, maxCost, groupKey };
      }
    }
  }
}

export function layoutStorageGraph(input: StorageGraphInput): StorageGraphLayout | null {
  const roomFor = Math.floor((input.width * input.height) / AREA_PER_BUBBLE);
  for (const { runningLimit, maxHubs, maxCost, groupKey } of layoutAttempts()) {
    const hubs = groupByProject(input.worktrees, maxHubs);
    const capacity = Math.max(hubs.length, Math.min(MAX_BUBBLES, roomFor));
    for (let shown = capacity; shown >= hubs.length; shown -= 2) {
      const drafts = chooseBubbles(hubs, input.runningPaths, shown, groupKey, runningLimit);
      for (const scale of input.zoomed ? ZOOMED_RADIUS_SCALES : RADIUS_SCALES) {
        const placed = place(input, hubs, drafts, scale, maxCost);
        if (!placed) continue;
        const drawsHubs = placed.hubPoints.length > 0;
        return {
          core: placed.core,
          hubs: placed.hubPoints.map((point, index) => {
            const hub = hubs[index]!;
            return {
              id: hub.id,
              projects: hub.projects,
              roots: [...new Set(hub.worktrees.map((worktree) => worktree.workspaceRoot))],
              width: hubWidth(hub),
              ...point,
            };
          }),
          bubbles: placed.nodes.map((node) => ({
            ...node,
            hubId: drawsHubs ? node.hubId : null,
            labelled: true,
          })),
          packed: false,
        };
      }
    }
  }
  return null;
}
