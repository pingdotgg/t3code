// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { StorageWorktree } from "./storageGraph.logic.ts";

import {
  type Box,
  type BubbleDraft,
  draftBubble,
  overlaps,
  type Point,
  rankStorageWorktrees,
  reservedStorageBoxes,
  STORAGE_RING_ORDER,
  storageCore,
  type StorageGraphBubble,
  type StorageGraphInput,
  type StorageGraphLayout,
  storageTone,
  type StorageTone,
} from "./storageGraph.logic.ts";

const CAPACITIES = [40, 24, 12];
const LABEL_LIMITS = [12, 6, 0];
const LABEL_EVERYONE_UP_TO = 40;
const RADIUS_SCALES = [1, 0.88, 0.77, 0.68, 0.6, 0.52, 0.45];
const MIN_RADIUS = 17;
const MAX_RADIUS = 66;
const MAX_FILL = 0.74;
const GAP = 5;
const EDGE_GAP = 12;
const CORE_GAP = 16;
const LABEL_WIDTH = 96;
const RUNNING_LABEL_WIDTH = 140;
const HOVER_LABEL_WIDTH = 190;
const LABEL_LINE_HEIGHT = 17;
const LABEL_GAP = 4;
const RUNNING_LABEL_GAP = 14;
const RUNNING_HALO = 9;
const SPOT_STEP = 11;
const SECTOR_COST = 170;

interface Spot extends Point {
  readonly angle: number;
  readonly reach: number;
}

interface Sector {
  readonly middle: number;
  readonly half: number;
}

interface PlacedCircle extends Point {
  readonly reach: number;
}

const FULL_TURN = Math.PI * 2;

const turnBetween = (left: number, right: number) => {
  const difference = Math.abs(left - right) % FULL_TURN;
  return Math.min(difference, FULL_TURN - difference);
};

const circleHitsBox = ({ x, y }: Point, radius: number, box: Box) =>
  Math.hypot(
    x - Math.min(Math.max(x, box.left), box.right),
    y - Math.min(Math.max(y, box.top), box.bottom),
  ) < radius;

function listSpots(input: StorageGraphInput): ReadonlyArray<Spot> {
  const { width, height } = input;
  const core = storageCore(input);
  const stretch = width / height;
  const spots: Spot[] = [];
  for (let y = EDGE_GAP + MIN_RADIUS; y <= height - EDGE_GAP - MIN_RADIUS; y += SPOT_STEP) {
    for (let x = EDGE_GAP + MIN_RADIUS; x <= width - EDGE_GAP - MIN_RADIUS; x += SPOT_STEP) {
      if (Math.hypot(x - core.x, y - core.y) < core.radius + CORE_GAP + MIN_RADIUS) continue;
      spots.push({
        x,
        y,
        angle: Math.atan2(y - core.y, x - core.x),
        reach: Math.hypot((x - core.x) / stretch, y - core.y),
      });
    }
  }
  return spots;
}

/** Labels point away from the total, so they stay clear of the links. */
const isAboveCore = (spot: Spot) => Math.sin(spot.angle) < -0.2;

function toneSectors(
  drafts: ReadonlyArray<BubbleDraft>,
  radiusOf: (draft: BubbleDraft) => number,
): ReadonlyMap<StorageTone, Sector> {
  const area = new Map<string, number>();
  for (const draft of drafts) {
    area.set(draft.tone, (area.get(draft.tone) ?? 0) + (radiusOf(draft) + GAP) ** 2);
  }
  const total = [...area.values()].reduce((sum, value) => sum + value, 0);
  const sectors = new Map<StorageTone, Sector>();
  let start = -Math.PI / 2;
  for (const tone of STORAGE_RING_ORDER) {
    if (!area.has(tone)) continue;
    const half = (area.get(tone)! / total) * Math.PI;
    sectors.set(tone, { middle: start + half, half });
    start += half * 2;
  }
  return sectors;
}

function pack(
  input: StorageGraphInput,
  spots: ReadonlyArray<Spot>,
  drafts: ReadonlyArray<BubbleDraft>,
  labelled: ReadonlySet<string>,
  scale: number,
): ReadonlyArray<StorageGraphBubble> | null {
  const { width, height } = input;
  const largest = Math.max(
    1,
    ...drafts.filter((draft) => !draft.grouped).map(({ bytes }) => bytes),
  );
  const radiusOf = (draft: BubbleDraft) =>
    Math.min(
      MAX_RADIUS * scale,
      Math.max(MIN_RADIUS, MAX_RADIUS * scale * Math.sqrt(draft.bytes / largest)),
    );
  const reachOf = (draft: BubbleDraft) => radiusOf(draft) + (draft.running ? RUNNING_HALO : 0);
  const needed = drafts.reduce((sum, draft) => sum + Math.PI * (reachOf(draft) + GAP / 2) ** 2, 0);
  const core = storageCore(input);
  if (needed > MAX_FILL * (width * height - Math.PI * (core.radius + CORE_GAP) ** 2)) return null;

  const sectors = toneSectors(drafts, radiusOf);
  const openSpots = new Map<StorageTone, ReadonlyArray<Spot>>(
    [...sectors].map(([tone, sector]) => {
      const cost = (spot: Spot) =>
        spot.reach +
        SECTOR_COST * Math.max(0, turnBetween(spot.angle, sector.middle) - sector.half);
      return [
        tone,
        spots
          .map((spot) => ({ spot, cost: cost(spot) }))
          .sort((left, right) => left.cost - right.cost)
          .map(({ spot }) => spot),
      ];
    }),
  );
  const circles: PlacedCircle[] = [{ x: core.x, y: core.y, reach: core.radius + CORE_GAP - GAP }];
  const boxes: Box[] = [...reservedStorageBoxes(input)];
  const taken = new Set<Spot>();
  const placed: StorageGraphBubble[] = [];

  for (const draft of drafts) {
    const radius = radiusOf(draft);
    const reach = reachOf(draft);
    const hasLabel = labelled.has(draft.id);
    const labelWidth = draft.running ? RUNNING_LABEL_WIDTH : LABEL_WIDTH;
    const labelHeight = LABEL_LINE_HEIGHT * (draft.running ? 2 : 1);
    const labelOffset = radius + (draft.running ? RUNNING_LABEL_GAP : LABEL_GAP);
    const labelOf = (spot: Spot): Box => {
      const top = isAboveCore(spot) ? spot.y - labelOffset - labelHeight : spot.y + labelOffset;
      return {
        left: spot.x - labelWidth / 2,
        right: spot.x + labelWidth / 2,
        top,
        bottom: top + labelHeight,
      };
    };
    const fits = (spot: Spot) => {
      if (
        taken.has(spot) ||
        spot.x - reach < EDGE_GAP ||
        spot.y - reach < EDGE_GAP ||
        spot.x + reach > width - EDGE_GAP ||
        spot.y + reach > height - EDGE_GAP ||
        circles.some(
          (other) => Math.hypot(other.x - spot.x, other.y - spot.y) < other.reach + reach + GAP,
        ) ||
        boxes.some((box) => circleHitsBox(spot, reach + GAP, box))
      ) {
        return false;
      }
      if (!hasLabel) return true;
      const label = labelOf(spot);
      return (
        label.left >= EDGE_GAP &&
        label.top >= EDGE_GAP &&
        label.right <= width - EDGE_GAP &&
        label.bottom <= height - EDGE_GAP &&
        !boxes.some((box) => overlaps(label, box, GAP)) &&
        !circles.some((other) => circleHitsBox(other, other.reach + GAP, label))
      );
    };
    const spot = openSpots.get(draft.tone)!.find(fits);
    if (!spot) return null;
    circles.push({ x: spot.x, y: spot.y, reach });
    if (hasLabel) boxes.push(labelOf(spot));
    for (const other of spots) {
      if (Math.hypot(other.x - spot.x, other.y - spot.y) < reach + MIN_RADIUS + GAP) {
        taken.add(other);
      }
    }
    const hoverHalf = HOVER_LABEL_WIDTH / 2 + GAP;
    placed.push({
      ...draft,
      hubId: null,
      x: spot.x,
      y: spot.y,
      radius,
      labelled: hasLabel,
      ...(hasLabel
        ? { labelWidth, labelAbove: isAboveCore(spot), labelShift: 0 }
        : {
            labelWidth: HOVER_LABEL_WIDTH,
            labelAbove: spot.y > height / 2,
            labelShift: Math.min(Math.max(spot.x, hoverHalf), width - hoverHalf) - spot.x,
          }),
    });
  }
  return placed;
}

export function draftPacked(
  input: Pick<StorageGraphInput, "runningPaths">,
  ranked: ReadonlyArray<StorageWorktree>,
  capacity: number,
): ReadonlyArray<BubbleDraft> {
  const { runningPaths } = input;
  const singles = ranked
    .slice(0, capacity)
    .map((worktree) => draftBubble(worktree.path, "", [worktree], runningPaths));
  const rest = new Map<StorageTone, StorageWorktree[]>();
  for (const worktree of ranked.slice(capacity)) {
    const tone = storageTone(worktree, runningPaths);
    const group = rest.get(tone);
    if (group) group.push(worktree);
    else rest.set(tone, [worktree]);
  }
  const groups = [...rest].map(([tone, worktrees]) =>
    draftBubble(
      worktrees.length === 1 ? worktrees[0]!.path : `packed:${tone}`,
      "",
      worktrees,
      runningPaths,
    ),
  );
  return [...groups, ...singles].sort(
    (left, right) => Number(right.running) - Number(left.running),
  );
}

export function packStorageBubbles(input: StorageGraphInput): StorageGraphLayout | null {
  const ranked = rankStorageWorktrees(input.worktrees, input.runningPaths);
  const spots = listSpots(input);
  for (const capacity of CAPACITIES) {
    if (capacity !== CAPACITIES.at(-1) && capacity / 2 > ranked.length) continue;
    const drafts = draftPacked(input, ranked, capacity);
    const limits =
      drafts.length <= LABEL_EVERYONE_UP_TO ? [drafts.length, ...LABEL_LIMITS] : LABEL_LIMITS;
    for (const limit of limits) {
      const labelled = new Set(drafts.slice(0, limit).map((draft) => draft.id));
      for (const scale of RADIUS_SCALES) {
        const bubbles = pack(input, spots, drafts, labelled, scale);
        if (bubbles) return { core: storageCore(input), hubs: [], bubbles, packed: true };
      }
    }
  }
  return null;
}
