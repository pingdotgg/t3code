import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { ForkBot } from "@t3tools/contracts";

import { type BotThread, botAsks, botAsksDue, botOwed } from "../Sidebar.forkBots.logic";
import type { FleetRect } from "./environmentsMap.logic";

export interface BotsMapNode<T> {
  readonly id: string;
  readonly bot: ForkBot;
  /** The bot's own thread; a settled helper that still carries its bot never stands in for it. */
  readonly thread: T | null;
  /** What the sidebar shows: the asks the bot last reported, and its one-line status. */
  readonly count: number;
  readonly owed: number;
  readonly due: boolean;
  readonly status: string | null;
  readonly running: boolean;
  readonly lastRunAt: string | null;
}

/** One brief linking to another bot's file. */
export interface BotsMapEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  /** Into a bot most of the fleet links to, such as the Scheduler; drawn only on request. */
  readonly hub: boolean;
}

export interface BotsMapCluster {
  readonly id: string;
  /** Null for the bots with no group. */
  readonly name: string | null;
  readonly leadId: string | null;
  /** The lead first, then by name. */
  readonly memberIds: ReadonlyArray<string>;
}

export interface BotsMap<T> {
  readonly nodes: ReadonlyMap<string, BotsMapNode<T>>;
  readonly edges: ReadonlyArray<BotsMapEdge>;
  readonly clusters: ReadonlyArray<BotsMapCluster>;
  readonly hubIds: ReadonlyArray<string>;
}

const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** A bot linked from at least this many others, and from most of the fleet, is a hub. */
const HUB_MIN_LINKS = 3;

export function buildBotsMap<T extends BotThread>(
  bots: ReadonlyArray<ForkBot>,
  threads: ReadonlyArray<T>,
): BotsMap<T> {
  const nodes = new Map<string, BotsMapNode<T>>();
  for (const bot of bots) {
    const own = threads.filter((thread) => thread.botId === bot.id);
    const thread = own.find((entry) => entry.settledOverride !== "settled") ?? own[0] ?? null;
    nodes.set(bot.id, {
      id: bot.id,
      bot,
      thread,
      count: thread === null ? 0 : botAsks(thread),
      owed: thread === null ? 0 : botOwed(thread),
      due: thread !== null && botAsksDue(thread),
      status: thread?.botReport?.status || null,
      running: thread !== null && isThreadWorking(thread),
      lastRunAt: thread?.latestRun?.completedAt ?? thread?.latestRun?.startedAt ?? null,
    });
  }
  const links = bots.flatMap((bot) =>
    (bot.links ?? []).filter((to) => nodes.has(to)).map((to) => ({ from: bot.id, to })),
  );
  const inbound = new Map<string, number>();
  for (const { to } of links) inbound.set(to, (inbound.get(to) ?? 0) + 1);
  const hubIds = [...inbound]
    .filter(([, count]) => count >= HUB_MIN_LINKS && count * 2 > bots.length - 1)
    .map(([id]) => id)
    .toSorted();
  const edges = links.map(({ from, to }) => ({
    id: `${from}>${to}`,
    from,
    to,
    hub: hubIds.includes(to),
  }));

  const groups = new Map<string | null, ForkBot[]>();
  for (const bot of bots) {
    const name = bot.group ?? null;
    groups.set(name, [...(groups.get(name) ?? []), bot]);
  }
  const clusters = [...groups]
    .toSorted(([left], [right]) =>
      left === null ? 1 : right === null ? -1 : byName.compare(left, right),
    )
    .map(([name, members]): BotsMapCluster => {
      const lead = name === null ? undefined : members.find((bot) => bot.lead);
      const rest = members
        .filter((bot) => bot !== lead)
        .toSorted((left, right) => byName.compare(left.name, right.name));
      return {
        id: name === null ? "ungrouped" : `group:${name}`,
        name,
        leadId: lead?.id ?? null,
        memberIds: [...(lead ? [lead.id] : []), ...rest.map((bot) => bot.id)],
      };
    });
  return { nodes, edges, clusters, hubIds };
}

/** A bot, the bots its brief links to, and the bots whose briefs link to it. */
export function botsMapNeighbors(
  edges: ReadonlyArray<BotsMapEdge>,
  id: string,
): { readonly nodes: ReadonlySet<string>; readonly edges: ReadonlySet<string> } {
  const touching = edges.filter((edge) => edge.from === id || edge.to === id);
  return {
    nodes: new Set([id, ...touching.flatMap((edge) => [edge.from, edge.to])]),
    edges: new Set(touching.map((edge) => edge.id)),
  };
}

export const BOTS_MAP_NODE = { width: 172, height: 44 } as const;
const GAP = 8;
const PAD = 12;
const LABEL = 26;
const CLUSTER_GAP = 20;
/** Below this canvas width clusters stack in one column, two bots across. */
const NARROW = 560;

export interface BotsMapLayout {
  readonly nodes: ReadonlyMap<string, FleetRect>;
  readonly clusters: ReadonlyMap<string, FleetRect>;
  readonly width: number;
  readonly height: number;
}

/** Each cluster is a box: its lead alone on the first row, its members in rows below. */
export function layoutBotsMap(
  clusters: ReadonlyArray<BotsMapCluster>,
  canvasWidth: number,
): BotsMapLayout {
  const narrow = canvasWidth < NARROW;
  const boxes = clusters.map((cluster) => {
    const members = cluster.memberIds.filter((id) => id !== cluster.leadId);
    const columns = Math.max(1, Math.min(narrow ? 2 : 3, members.length));
    const rows = (cluster.leadId === null ? 0 : 1) + Math.ceil(members.length / columns);
    return {
      cluster,
      members,
      columns,
      width: columns * BOTS_MAP_NODE.width + (columns - 1) * GAP + PAD * 2,
      height: LABEL + rows * BOTS_MAP_NODE.height + Math.max(0, rows - 1) * GAP + PAD,
    };
  });
  const widest = Math.max(0, ...boxes.map((box) => box.width));
  const room = narrow ? widest : Math.max(widest, canvasWidth - 56);
  const shelves: Array<typeof boxes> = [];
  for (const box of boxes) {
    const shelf = shelves.at(-1);
    const used = shelf?.reduce((sum, entry) => sum + entry.width + CLUSTER_GAP, 0) ?? 0;
    if (shelf !== undefined && used + box.width <= room) shelf.push(box);
    else shelves.push([box]);
  }
  const shelfWidth = (shelf: typeof boxes) =>
    shelf.reduce((sum, box) => sum + box.width, 0) + (shelf.length - 1) * CLUSTER_GAP;
  const width = Math.max(0, ...shelves.map(shelfWidth));
  const nodes = new Map<string, FleetRect>();
  const placed = new Map<string, FleetRect>();
  let y = 0;
  for (const shelf of shelves) {
    // Each shelf is centred, so a short last one sits under the middle of the map.
    let x = (width - shelfWidth(shelf)) / 2;
    for (const box of shelf) {
      placed.set(box.cluster.id, { x, y, width: box.width, height: box.height });
      let row = 0;
      if (box.cluster.leadId !== null) {
        nodes.set(box.cluster.leadId, {
          x: x + (box.width - BOTS_MAP_NODE.width) / 2,
          y: y + LABEL,
          ...BOTS_MAP_NODE,
        });
        row = 1;
      }
      box.members.forEach((id, index) => {
        const column = index % box.columns;
        const line = row + Math.floor(index / box.columns);
        nodes.set(id, {
          x: x + PAD + column * (BOTS_MAP_NODE.width + GAP),
          y: y + LABEL + line * (BOTS_MAP_NODE.height + GAP),
          ...BOTS_MAP_NODE,
        });
      });
      x += box.width + CLUSTER_GAP;
    }
    y += Math.max(...shelf.map((box) => box.height)) + CLUSTER_GAP;
  }
  return { nodes, clusters: placed, width, height: Math.max(0, y - CLUSTER_GAP) };
}

/** Where a line toward `toward` leaves the border of `rect`. */
function borderPoint(rect: FleetRect, toward: { x: number; y: number }) {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  const t = Math.min(
    dx === 0 ? Infinity : rect.width / 2 / Math.abs(dx),
    dy === 0 ? Infinity : rect.height / 2 / Math.abs(dy),
  );
  return Number.isFinite(t) ? { x: cx + dx * t, y: cy + dy * t } : { x: cx, y: cy };
}

/** A gentle curve from one card's border to the other's, bowed so A→B and B→A never overlap. */
export function botsMapEdgePath(from: FleetRect, to: FleetRect): string {
  const centre = (rect: FleetRect) => ({
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  });
  const start = borderPoint(from, centre(to));
  const end = borderPoint(to, centre(from));
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const mx = (start.x + end.x) / 2 - dy * 0.15;
  const my = (start.y + end.y) / 2 + dx * 0.15;
  const round = (value: number) => Math.round(value * 10) / 10;
  return `M${round(start.x)} ${round(start.y)}Q${round(mx)} ${round(my)} ${round(end.x)} ${round(end.y)}`;
}
