import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import {
  USAGE_CONTRACT_VERSION,
  UsageProviderKind,
  type UsageSummary,
} from "@t3tools/contracts/usage";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import * as Schema from "effect/Schema";

import { type ComputerUsage, usageByComputer } from "./usageMerge.ts";

export interface WrappedMachine {
  readonly id: string;
  readonly label: string;
  readonly kind: EnvironmentMachineKind;
  /** API-price USD of what T3 Code ran. */
  readonly t3Usd: number;
  /** API-price USD in every tool, or T3 Code's alone when nothing else could be read. */
  readonly usd: number;
  readonly countsOtherTools: boolean;
  /** False when more was spent there than could be counted, which also makes the share wrong. */
  readonly isComplete: boolean;
}

export interface WrappedMachines {
  /** Most first. */
  readonly list: ReadonlyArray<WrappedMachine>;
  readonly t3Usd: number;
  readonly usd: number;
  readonly countsOtherTools: boolean;
  /** False when a machine is missing here or has more than could be counted. */
  readonly isComplete: boolean;
}

export interface WrappedMachineSource {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly kind: EnvironmentMachineKind;
  readonly history: WrappedHistory;
  /** Null when its usage was not read. */
  readonly usage: UsageSummary | null;
  /** At least one agent there may not be read, by an answer or for want of one. */
  readonly hasUnreadAgents: boolean;
}

/** What T3 Code ran as the history shows it, or all of it for a provider whose sessions have no known id. */
const knownUsd = (spend: { readonly usd: number; readonly t3Usd: number } | undefined) =>
  spend === undefined ? 0 : spend.t3Usd > 0 ? spend.t3Usd : spend.usd;

const NOT_READ: ComputerUsage["spend"] = new Map();

/** Prices and rounding differ a little between a turn's counts and the history on disk. */
const LEAST_KNOWN_SHARE = 0.9;

const isUsageProvider = Schema.is(UsageProviderKind);

/** The provider whose history on disk holds a driver's sessions too. */
function usageProviderOf(driver: string): UsageProviderKind | null {
  const provider = driver === "claudeAgent" ? "claude" : driver;
  return isUsageProvider(provider) ? provider : null;
}

type WrappedSpend = NonNullable<WrappedHistory["spend"]>;

/**
 * The UTC day the spend period starts on, when that is after the first priced turn; else null.
 * Turns stored without token counts cost something too, so a stretch where they outweigh the
 * priced ones would be named with almost nothing of what it cost. The period starts on the priced
 * day from which priced spend exceeds the estimate of the missed turns by the most.
 */
export function wrappedSpendStart(histories: ReadonlyArray<WrappedHistory>): number | null {
  // A thread moved between machines is on both, and counts once, as in the report.
  const priced = new Map<string, { readonly dayMs: number; readonly usd: number }>();
  const missed = new Map<string, { readonly dayMs: number; readonly usd: number }>();
  for (const { threads, spend } of histories) {
    if (!spend || spend.items.length === 0) continue;
    // An older server has no days to start a later period from.
    if (spend.days === undefined) return null;
    for (const [list, rows] of [
      [priced, spend.byDay ?? []],
      [missed, spend.missed ?? []],
    ] as const) {
      for (const [t, dayMs, usd] of rows) {
        const key = `${threads[t]}\n${dayMs}`;
        if (usd > (list.get(key)?.usd ?? 0)) list.set(key, { dayMs, usd });
      }
    }
  }
  const net = new Map<number, number>();
  const pricedDays = new Set<number>();
  for (const { dayMs, usd } of priced.values()) {
    pricedDays.add(dayMs);
    net.set(dayMs, (net.get(dayMs) ?? 0) + usd);
  }
  for (const { dayMs, usd } of missed.values()) net.set(dayMs, (net.get(dayMs) ?? 0) - usd);
  let start: number | null = null;
  let first: number | null = null;
  let best = -Infinity;
  let ahead = 0;
  for (const [dayMs, usd] of Array.from(net).sort((a, b) => b[0] - a[0])) {
    ahead += usd;
    if (!pricedDays.has(dayMs)) continue;
    first = dayMs;
    // Going back in time, so of two equal starts the earlier one wins.
    if (ahead >= best) {
      best = ahead;
      start = dayMs;
    }
  }
  return start === first ? null : start;
}

/** A machine's `items`, or of the days from `from` on alone. */
export function wrappedSpendItems(spend: WrappedSpend, from: number | null): WrappedSpend["items"] {
  if (from === null || spend.days === undefined) return spend.items;
  const items = new Map<string, WrappedSpend["items"][number]>();
  for (const [t, dayMs, m, d, usd] of spend.days) {
    if (dayMs < from) continue;
    const key = `${t}:${m ?? ""}:${d}`;
    const item = items.get(key);
    items.set(key, { t, ...(m === null ? {} : { m }), d, usd: (item?.usd ?? 0) + usd });
  }
  return Array.from(items.values());
}

/** When the spend period starts. Earlier spend has no T3 Code side to compare. */
export const wrappedSpendSince = (histories: ReadonlyArray<WrappedHistory>): number | null => {
  const start = wrappedSpendStart(histories);
  if (start !== null) return start;
  const starts = histories.flatMap(({ spend }) => (spend && spend.since > 0 ? [spend.since] : []));
  return starts.length === 0 ? null : Math.min(...starts);
};

/**
 * What each computer spent. A provider's history on disk includes the sessions T3 Code ran, so the
 * larger of the two counts, never their sum. It also has the subagents those sessions started,
 * which T3 Code's own turns lack, while the turns have sessions since deleted from disk.
 */
export function wrappedMachines(
  sources: ReadonlyArray<WrappedMachineSource>,
): WrappedMachines | undefined {
  // A thread moved between machines is on both. It counts where it cost more, as in the report.
  const claims = new Map<string, { source: WrappedMachineSource; driver: string; usd: number }>();
  const from = wrappedSpendStart(sources.map(({ history }) => history));
  for (const source of sources) {
    const { threads, models, spend } = source.history;
    for (const { t, m, d = "", usd } of spend ? wrappedSpendItems(spend, from) : []) {
      const key = `${threads[t]}\n${m === undefined ? "" : models[m]?.name}\n${d}`;
      const claim = claims.get(key);
      if (!claim || usd > claim.usd) claims.set(key, { source, driver: d, usd });
    }
  }
  const computers = usageByComputer(
    sources.flatMap(({ environmentId, label, usage }) =>
      usage === null ? [] : [{ environmentId, label, summary: usage }],
    ),
    USAGE_CONTRACT_VERSION,
  );
  const grouped = new Set(computers.flatMap(({ environmentIds }) => environmentIds));
  const groups = [
    ...computers,
    ...sources.flatMap(({ environmentId }) =>
      grouped.has(environmentId) ? [] : [{ environmentIds: [environmentId], spend: NOT_READ }],
    ),
  ];

  const list = groups
    .map(({ environmentIds, spend }): WrappedMachine => {
      const inT3 = new Map<UsageProviderKind | null, number>();
      const byEnvironment = new Map(environmentIds.map((id) => [id, 0]));
      for (const { source, driver, usd } of claims.values()) {
        const known = byEnvironment.get(source.environmentId);
        if (known === undefined) continue;
        byEnvironment.set(source.environmentId, known + usd);
        const provider = usageProviderOf(driver);
        inT3.set(provider, (inT3.get(provider) ?? 0) + usd);
      }
      let t3Usd = 0;
      let usd = 0;
      for (const provider of new Set([...inT3.keys(), ...spend.keys()])) {
        const onDisk = provider === null ? undefined : spend.get(provider);
        const ran = Math.max(inT3.get(provider) ?? 0, onDisk?.t3Usd ?? 0);
        t3Usd += ran;
        usd += Math.max(ran, onDisk?.usd ?? 0);
      }
      // One computer can run several servers. It goes by the name of the one used most.
      const [busiest] = Array.from(byEnvironment).sort((a, b) => b[1] - a[1])[0]!;
      const { label, kind } = sources.find(({ environmentId }) => environmentId === busiest)!;
      return {
        id: busiest,
        label,
        kind,
        t3Usd,
        usd,
        countsOtherTools: spend.size > 0,
        isComplete:
          spend.size > 0 &&
          !sources.some(
            ({ environmentId, hasUnreadAgents }) =>
              hasUnreadAgents && environmentIds.includes(environmentId),
          ) &&
          // History that lacks what T3 Code itself ran was deleted or not read, and so may be the rest.
          Array.from(inT3).every(
            ([provider, ran]) =>
              provider === null ||
              ran < 1 ||
              knownUsd(spend.get(provider)) >= ran * LEAST_KNOWN_SHARE,
          ),
      };
    })
    .filter(({ usd }) => usd >= 1)
    .sort((a, b) => b.usd - a.usd);
  if (list.length === 0) return undefined;
  return {
    list,
    t3Usd: list.reduce((total, { t3Usd }) => total + t3Usd, 0),
    usd: list.reduce((total, { usd }) => total + usd, 0),
    countsOtherTools: list.some(({ countsOtherTools }) => countsOtherTools),
    // An older T3 Code cannot say what its turns cost.
    isComplete:
      list.every(({ isComplete }) => isComplete) &&
      sources.every(({ history }) => history.spend !== undefined),
  };
}
