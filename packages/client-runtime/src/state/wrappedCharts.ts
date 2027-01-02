import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import { startedCurve, type WrappedReport } from "@t3tools/shared/wrappedReport";

import { familyColor } from "./wrappedFamilies.ts";

/* Geometry of the Wrapped slides' charts that both clients draw. */

let joined: ReadonlyArray<number> | null = null;

/** The share of people who had started by each day of the year, eased over a week. */
export const joinedShares = (): ReadonlyArray<number> => {
  if (joined) return joined;
  const curve = startedCurve();
  const at = (day: number) => {
    const next = Math.max(
      1,
      curve.findIndex((point) => point.day >= day),
    );
    const [from, to] = [curve[next - 1]!, curve[next]!];
    return from.share + ((to.share - from.share) * (day - from.day)) / (to.day - from.day);
  };
  const last = curve.at(-1)!.day;
  joined = Array.from({ length: last + 1 }, (_, day) => {
    const reach = Math.min(4, day, last - day);
    let sum = 0;
    for (let near = day - reach; near <= day + reach; near += 1) sum += at(near);
    return sum / (reach * 2 + 1);
  });
  return joined;
};

export const JOINED_MILESTONES = [0.01, 0.1, 0.25, 0.5] as const;

/**
 * Bars are the square root of the share, or ten quiet months would lie flat beside the last two.
 * The milestones say the real shares.
 */
export const joinedHeight = (share: number) => Math.sqrt(share) * 86;

type Handoffs = NonNullable<WrappedReport["handoffs"]>;

interface FlowNode {
  readonly name: string;
  readonly family: WrappedFamily;
  readonly tasks: number;
}

export interface PlacedFlowNode extends FlowNode {
  readonly y: number;
  readonly height: number;
}

/**
 * The handoffs as two columns of models, each drawn 1000 tall, and a ribbon for each pair. The
 * busiest pair goes on top of both sides, so its band runs straight across.
 */
export function handoffFlow(pairs: Handoffs, portrait: boolean) {
  const most = pairs[0]!;
  const nodes = (side: "from" | "to"): ReadonlyArray<FlowNode> => {
    const byName = new Map<string, FlowNode>();
    for (const pair of pairs) {
      const { name, family } = pair[side];
      byName.set(name, { name, family, tasks: (byName.get(name)?.tasks ?? 0) + pair.tasks });
    }
    const first = most[side].name;
    return [...byName.values()].sort(
      (a, b) => Number(b.name === first) - Number(a.name === first) || b.tasks - a.tasks,
    );
  };
  // A small model still needs room for its name.
  const place = (list: ReadonlyArray<FlowNode>) => {
    const total = list.reduce((sum, node) => sum + node.tasks, 0);
    const gap = 26;
    const least = portrait ? 62 : 74;
    const raw = list.map((node) => Math.max(least, (node.tasks / total) * 1000));
    const scale = (1000 - gap * (list.length - 1)) / raw.reduce((sum, height) => sum + height, 0);
    let y = 0;
    return new Map(
      list.map((node, index) => {
        const height = raw[index]! * scale;
        const entry = { ...node, y, height, used: 0 };
        y += height + gap;
        return [node.name, entry] as const;
      }),
    );
  };
  const left = place(nodes("from"));
  const right = place(nodes("to"));
  const ribbons = pairs.map((pair, index) => {
    const a = left.get(pair.from.name)!;
    const b = right.get(pair.to.name)!;
    const [ah, bh] = [(pair.tasks / a.tasks) * a.height, (pair.tasks / b.tasks) * b.height];
    const [ay, by] = [a.y + a.used, b.y + b.used];
    a.used += ah;
    b.used += bh;
    return {
      key: `${pair.from.name}>${pair.to.name}`,
      path: `M0,${ay} C500,${ay} 500,${by} 1000,${by} V${by + bh} C500,${by + bh} 500,${ay + ah} 0,${ay + ah} Z`,
      pair,
      main: index === 0,
      color: familyColor(pair.from.family, true),
    };
  });
  const placed = (side: typeof left): ReadonlyArray<PlacedFlowNode> =>
    [...side.values()].map(({ used: _used, ...node }) => node);
  return { left: placed(left), right: placed(right), ribbons };
}
