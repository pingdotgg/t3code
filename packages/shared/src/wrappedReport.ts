import type { WrappedFamily, WrappedHistory, WrappedModel } from "@t3tools/contracts/wrapped";
import * as DateTime from "effect/DateTime";

import { formatUsageDay } from "./usageFormat.ts";
import {
  COMPARED_FROM,
  EVERYONE,
  type EveryoneStat,
  WRAPPED_UNTIL,
  WRAPPED_YEAR,
} from "./wrappedEveryone.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const DRIVER_FAMILY: Readonly<Record<string, WrappedFamily>> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "gemini",
  cursor: "cursor",
  opencode: "opencode",
  kiro: "kiro",
  muse: "muse",
  pi: "pi",
  fx: "fx",
};

export function wrappedFamilyOf(driver: string | null, model: string): WrappedFamily {
  if (/claude/i.test(model)) return "claude";
  if (/gemini/i.test(model)) return "gemini";
  if (/gpt|codex/i.test(model)) return "codex";
  if (/grok/i.test(model)) return "cursor";
  if (/muse/i.test(model)) return "muse";
  return (driver !== null && DRIVER_FAMILY[driver]) || "other";
}

/** "Claude Opus 5.5" and "Gemini 3.8 Flash (High)" are "Opus 5.5" and "Gemini 3.8 Flash" here. */
export const wrappedModelName = (name: string) =>
  name.replace(/^Claude /u, "").replace(/ \((?:Minimal|Low|Medium|High|Max)\)$/u, "");

/** With fewer prompts than this, a year has nothing to tell. */
export const WRAPPED_MIN_PROMPTS = 20;

/** How much time one bar covers. Most people are new, so short histories use weeks or days. */
export type WrappedUnit = "month" | "week" | "day";

export interface WrappedTrend {
  /** One bar per period, oldest first. Null when the period has too little to show. */
  readonly bars: ReadonlyArray<{ readonly start: string; readonly value: number | null }>;
  /** Index of the highest bar with enough active days to name. */
  readonly peak: number;
  /** Index of the newest bar with enough active days to name. */
  readonly latest: number;
  /** Index of the oldest such bar when `latest` is far from it; null when little changed. */
  readonly changedFrom: number | null;
}

/** One of the viewer's numbers against everyone else's, over the compared days. */
export interface WrappedComparison {
  readonly value: number;
  /** The median of everyone else. */
  readonly typical: number;
  readonly topPercent: number;
}

/** Stats that can earn a place among everyone else. */
export type WrappedRanking =
  | "agentsAtOnce"
  | "tasksHandedOff"
  | "agentMinutesPerPrompt"
  | "busiestDay"
  | "nightPrompts"
  | "earlyPrompts"
  | "weekendPrompts"
  | "phonePrompts";

/** A person's year over all their machines. A part is missing when there is too little for it. */
export interface WrappedReport {
  readonly year: number;
  /** The days the comparisons cover, both included. */
  readonly comparedFrom: string;
  readonly comparedTo: string;
  readonly unit: WrappedUnit;
  /** The first day with a prompt; null without any. */
  readonly since: string | null;
  readonly prompts: number;
  readonly settledThreads: number;
  /** Prompts on every active day, oldest first. */
  readonly daily: ReadonlyArray<{ readonly day: string; readonly prompts: number }>;
  readonly families?: ReadonlyArray<{
    readonly start: string;
    /** Shares from 0 to 1, of the families used; null when the period has too little to show. */
    readonly shares: Readonly<Partial<Record<WrappedFamily, number>>> | null;
  }>;
  /** The most prompted model of each day, and for how many days each one was that. */
  readonly mainModel?: {
    readonly days: ReadonlyArray<{ readonly day: string; readonly model: string }>;
    readonly ranking: ReadonlyArray<{ readonly model: WrappedModel; readonly days: number }>;
  };
  /** Tasks one model handed to another, most first. */
  readonly handoffs?: ReadonlyArray<{
    readonly from: WrappedModel;
    readonly to: WrappedModel;
    readonly tasks: number;
  }>;
  readonly promptsPerDay?: WrappedTrend;
  readonly hours?: {
    /** Prompts in each local hour, midnight first. */
    readonly prompts: ReadonlyArray<number>;
    readonly busiest: number;
    /** The longest stretch with almost no prompts. It can wrap past midnight. */
    readonly quiet?: { readonly from: number; readonly length: number };
  };
  /** The share of people who started later, from 0 to 100. */
  readonly startedBeforePercent?: number;
  /** Most agents working at the same moment in the compared days, ranked or not. */
  readonly peakAgents: number;
  /** That moment, and when each of those agents started and finished. */
  readonly peak?: { readonly at: number; readonly spans: ReadonlyArray<Span> };
  /** Only places in the top 10%, rarest first. */
  readonly rankings: ReadonlyArray<WrappedComparison & { readonly stat: WrappedRanking }>;
}

interface Span {
  readonly startedAt: number;
  readonly endedAt: number;
}

interface Sent {
  readonly threadId: string;
  readonly sentAt: number;
  readonly fromPhone: boolean;
  /** False for answers to agents and for slash commands, which buttons also send. */
  readonly typed: boolean;
  readonly family: WrappedFamily;
  readonly model: WrappedModel | undefined;
}

interface Prompt extends Sent {
  readonly day: string;
  readonly hour: number;
}

interface Task {
  readonly threadId: string;
  readonly endedAt: number;
  readonly from: WrappedModel | undefined;
  readonly to: WrappedModel | undefined;
}

interface Period {
  readonly start: string;
  readonly prompts: ReadonlyArray<Prompt>;
  readonly days: ReadonlyMap<string, ReadonlyArray<Prompt>>;
  readonly enough: boolean;
}

/** Prompts a bar needs to be drawn, and active days it needs to be named in a sentence. */
const PERIOD_LIMITS = {
  month: { prompts: 20, activeDays: 10 },
  week: { prompts: 8, activeDays: 3 },
  day: { prompts: 3, activeDays: 1 },
} as const satisfies Record<WrappedUnit, { prompts: number; activeDays: number }>;

const addDays = (day: string, days: number) =>
  DateTime.formatIsoDateUtc(DateTime.makeUnsafe(Date.parse(day) + days * DAY_MS));
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
/** 0 is Monday. */
const weekday = (day: string) => (DateTime.getPartUtc(DateTime.makeUnsafe(day), "weekDay") + 6) % 7;

/** The top percent a cutoff at `index` stands for: 50% at the first, 0.1% at the last. */
const cutoffPercent = (index: number, count: number) => 50 * (0.1 / 50) ** (index / (count - 1));

/**
 * The share of people who had started by each day since January 1. The table stops at the median,
 * so the later half is one straight line up to the day it was taken.
 */
export function startedCurve(): ReadonlyArray<{ readonly day: number; readonly share: number }> {
  const days = EVERYONE.started;
  const byDay = new Map<number, number>();
  for (const [index, day] of days.entries()) {
    byDay.set(day, Math.max(byDay.get(day) ?? 0, cutoffPercent(index, days.length) / 100));
  }
  return [
    { day: 0, share: 0 },
    ...Array.from(byDay, ([day, share]) => ({ day, share })).sort((a, b) => a.day - b.day),
    { day: daysBetween(`${WRAPPED_YEAR}-01-01`, WRAPPED_UNTIL.slice(0, 10)), share: 1 },
  ];
}

/**
 * The top percent a value is in, or null below the median. Usage falls off on a curve, so between
 * two cutoffs it is read on a log scale; dates are read on a straight line.
 */
function topPercent(
  value: number,
  cutoffs: ReadonlyArray<number>,
  scale: "log" | "linear" = "log",
): number | null {
  const index = cutoffs.findLastIndex((cutoff) => value >= cutoff);
  if (index < 0) return null;
  const from = cutoffs[index]!;
  const to = cutoffs[index + 1];
  const percent = cutoffPercent(index, cutoffs.length);
  if (to === undefined) return percent;
  const next = cutoffPercent(index + 1, cutoffs.length);
  return scale === "linear"
    ? percent + ((next - percent) * (value - from)) / (to - from)
    : percent * (next / percent) ** (Math.log(value / from) / Math.log(to / from));
}

const periodStart = (day: string, unit: WrappedUnit) =>
  unit === "month" ? `${day.slice(0, 7)}-01` : unit === "week" ? addDays(day, -weekday(day)) : day;

const nextPeriod = (start: string, unit: WrappedUnit) =>
  unit === "month"
    ? periodStart(addDays(start, 31), unit)
    : addDays(start, unit === "week" ? 7 : 1);

/** Every period from the one with `first` to the one with `last`, empty ones too. */
function periodStarts(first: string, last: string, unit: WrappedUnit): ReadonlyArray<string> {
  const starts: string[] = [];
  const end = periodStart(last, unit);
  for (let start = periodStart(first, unit); start <= end; start = nextPeriod(start, unit)) {
    starts.push(start);
  }
  return starts;
}

function splitPeriods(prompts: ReadonlyArray<Prompt>, unit: WrappedUnit): ReadonlyArray<Period> {
  const first = prompts[0];
  const last = prompts.at(-1);
  if (!first || !last) return [];
  const byStart = Map.groupBy(prompts, (prompt) => periodStart(prompt.day, unit));
  const periods = periodStarts(first.day, last.day, unit).map((start): Period => {
    const list = byStart.get(start) ?? [];
    return {
      start,
      prompts: list,
      days: Map.groupBy(list, (prompt) => prompt.day),
      enough: list.length >= PERIOD_LIMITS[unit].prompts,
    };
  });
  return periods.slice(
    periods.findIndex((period) => period.enough),
    periods.findLastIndex((period) => period.enough) + 1,
  );
}

/** Average prompts on an active day, per period. */
function trend(periods: ReadonlyArray<Period>, unit: WrappedUnit): WrappedTrend | undefined {
  const round = Math.round;
  const bars = periods.map((period) => {
    const value = period.enough ? period.prompts.length / period.days.size : null;
    return {
      start: period.start,
      value,
      named: value !== null && period.days.size >= PERIOD_LIMITS[unit].activeDays,
    };
  });
  const candidates = bars.filter((bar) => bar.named);
  if (candidates.length < 3) return undefined;
  const peak = candidates.reduce((top, bar) => (bar.value! > top.value! ? bar : top));
  // A period that just started can have a wild average. It may not stand taller than the peak.
  const shown = bars.map((bar) =>
    bar.value !== null && bar.value > peak.value! ? { ...bar, value: null } : bar,
  );
  const drawn = shown.slice(
    shown.findIndex((bar) => bar.value !== null),
    shown.findLastIndex((bar) => bar.value !== null) + 1,
  );
  const oldest = drawn.findIndex((bar) => bar.named);
  const latest = drawn.findLastIndex((bar) => bar.named);
  const from = drawn[oldest]!.value!;
  const to = drawn[latest]!.value!;
  if (from === 0) return undefined;
  // One day against another is mostly noise.
  const changed =
    unit !== "day" && round(from) !== round(to) && (to / from >= 1.5 || to / from <= 0.67);
  // Without a change, the card names the peak. Two equal bars have none.
  const tied = drawn.filter((bar) => bar.value !== null && round(bar.value) === round(peak.value!));
  if (!changed && tied.length > 1) return undefined;
  return {
    bars: drawn.map(({ start, value }) => ({ start, value })),
    peak: drawn.findIndex((bar) => bar.start === peak.start),
    latest,
    changedFrom: changed ? oldest : null,
  };
}

/** The moment most spans were open. One that ends as another starts does not overlap it. */
function busiestMoment(spans: ReadonlyArray<Span>): WrappedReport["peak"] {
  const events = spans
    .flatMap((span) => [
      { at: span.startedAt, change: 1 },
      { at: span.endedAt, change: -1 },
    ])
    .sort((a, b) => a.at - b.at || a.change - b.change);
  let open = 0;
  let most = 0;
  let peakAt = 0;
  for (const { at, change } of events) {
    open += change;
    if (open > most) {
      most = open;
      peakAt = at;
    }
  }
  if (most === 0) return undefined;
  return {
    at: peakAt,
    spans: spans
      .filter((span) => span.startedAt <= peakAt && span.endedAt > peakAt)
      .sort((a, b) => a.startedAt - b.startedAt),
  };
}

function familyShares(
  periods: ReadonlyArray<Period>,
  unit: WrappedUnit,
): WrappedReport["families"] {
  if (periods.filter((period) => period.enough).length < (unit === "month" ? 2 : 3))
    return undefined;
  return periods.map(({ start, prompts, enough }) => ({
    start,
    shares: enough
      ? Object.fromEntries(
          Array.from(
            Map.groupBy(prompts, (prompt) => prompt.family),
            ([family, list]) => [family, list.length / prompts.length],
          ),
        )
      : null,
  }));
}

type ModelPrompt = Prompt & { readonly model: WrappedModel };

function mainModel(prompts: ReadonlyArray<ModelPrompt>): WrappedReport["mainModel"] {
  const days = Array.from(
    Map.groupBy(prompts, (prompt) => prompt.day),
    ([day, list]) => {
      const [top] = Array.from(Map.groupBy(list, (prompt) => prompt.model.name).values()).sort(
        (a, b) => b.length - a.length,
      );
      return { day, model: top![0]!.model };
    },
  );
  const ranking = Array.from(Map.groupBy(days, (entry) => entry.model.name).values(), (list) => ({
    model: list[0]!.model,
    days: list.length,
  })).sort((a, b) => b.days - a.days);
  if (days.length < 5 || ranking.length < 2) return undefined;
  return { days: days.map(({ day, model }) => ({ day, model: model.name })), ranking };
}

function handoffs(
  tasks: ReadonlyArray<Task>,
  ownThreads: ReadonlySet<string>,
): WrappedReport["handoffs"] {
  // A model that starts copies of itself would hide who works with whom.
  const between = tasks.flatMap(({ threadId, from, to }) =>
    ownThreads.has(threadId) && from && to && from.name !== to.name ? [{ from, to }] : [],
  );
  if (between.length < 50) return undefined;
  return Array.from(
    Map.groupBy(between, ({ from, to }) => `${from.name}\n${to.name}`).values(),
    (list) => ({
      from: list[0]!.from,
      to: list[0]!.to,
      tasks: list.length,
    }),
  )
    .sort((a, b) => b.tasks - a.tasks)
    .filter((pair) => pair.tasks >= between.length * 0.02)
    .slice(0, 10);
}

function hoursOfDay(prompts: ReadonlyArray<Prompt>): WrappedReport["hours"] {
  const hours = Array.from({ length: 24 }, () => 0);
  for (const prompt of prompts) hours[prompt.hour]! += 1;
  const at = (hour: number) => hours[hour % 24]!;
  // A quiet hour has under a quarter of an average hour's prompts.
  const quietBelow = prompts.length / 24 / 4;
  let quiet = { from: 0, length: 0 };
  for (let from = 0; from < 24; from += 1) {
    let length = 0;
    while (length < 24 && at(from + length) < quietBelow) length += 1;
    if (length > quiet.length) quiet = { from, length };
  }
  if (prompts.length < 100) return undefined;
  return {
    prompts: hours,
    busiest: hours.indexOf(Math.max(...hours)),
    ...(quiet.length < 3 ? {} : { quiet }),
  };
}

/** Every machine's events in one list. A thread moved between machines can be on both. */
function mergeHistories(histories: ReadonlyArray<WrappedHistory>) {
  const prompts: Sent[] = [];
  const settled = new Map<string, number>();
  const turns: Span[] = [];
  const tasks: Task[] = [];
  // Only another machine's copy is a duplicate: one machine can have two events at one moment.
  const seen = new Set<string>();
  for (const history of histories) {
    const own = new Set<string>();
    const isNew = (...parts: ReadonlyArray<string | number>) => {
      const key = parts.join(" ");
      own.add(key);
      return !seen.has(key);
    };
    const thread = (index: number) => history.threads[index] ?? "";
    const model = (index: number | undefined) =>
      index === undefined ? undefined : history.models[index];
    for (const { t, at, f, m, phone, untyped } of history.prompts) {
      if (!isNew("prompt", thread(t), at)) continue;
      prompts.push({
        threadId: thread(t),
        sentAt: at,
        family: f,
        model: model(m),
        fromPhone: phone === 1,
        typed: untyped !== 1,
      });
    }
    for (const [t, at] of history.settled) {
      settled.set(thread(t), Math.max(at, settled.get(thread(t)) ?? 0));
    }
    for (const [t, startedAt, endedAt] of history.turns) {
      if (isNew("turn", thread(t), startedAt, endedAt)) turns.push({ startedAt, endedAt });
    }
    for (const { t, at, from, to } of history.tasks) {
      if (!isNew("task", thread(t), at)) continue;
      tasks.push({ threadId: thread(t), endedAt: at, from: model(from), to: model(to) });
    }
    for (const key of own) seen.add(key);
  }
  return {
    prompts: prompts.sort((a, b) => a.sentAt - b.sentAt),
    settled: Array.from(settled, ([threadId, settledAt]) => ({ threadId, settledAt })),
    turns,
    tasks,
  };
}

const FIRST_DAY = `${WRAPPED_YEAR}-01-01`;

/** Some systems report a zone that `Intl` rejects, such as `Etc/Unknown`. */
function supportedTimeZone(timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

/** One person's Wrapped from all their machines. Limits and places apply to the combined events. */
export function buildWrappedReport(
  histories: ReadonlyArray<WrappedHistory>,
  systemTimeZone: string,
): WrappedReport {
  const history = mergeHistories(histories);
  const timeZone = supportedTimeZone(systemTimeZone);
  const dayFormat = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const hourFormat = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  });
  const hourOf = (at: number) => Number(hourFormat.format(at));
  // Late nights belong to the evening before, so a day starts at 6 AM. None is before January 1.
  const dayOf = (at: number) => {
    const day = addDays(formatUsageDay(dayFormat, at), hourOf(at) < 6 ? -1 : 0);
    return day < FIRST_DAY ? FIRST_DAY : day;
  };
  const all = history.prompts.map((prompt) => ({
    ...prompt,
    day: dayOf(prompt.sentAt),
    hour: hourOf(prompt.sentAt),
  }));

  // One paste can arrive as many messages, so count messages in quick succession once.
  const lastSent = new Map<string, number>();
  const prompts = all.filter((prompt) => {
    if (!prompt.typed) return false;
    const gap = prompt.sentAt - (lastSent.get(prompt.threadId) ?? 0);
    lastSent.set(prompt.threadId, prompt.sentAt);
    return gap >= 2_000;
  });
  const first = prompts[0];
  const ownThreads = new Set(prompts.map((prompt) => prompt.threadId));
  const settledThreads = history.settled.filter(({ threadId }) => ownThreads.has(threadId));
  const withModel = prompts.flatMap((prompt): ModelPrompt[] =>
    prompt.model === undefined ? [] : [{ ...prompt, model: prompt.model }],
  );

  const activeDays = first ? daysBetween(first.day, prompts.at(-1)!.day) + 1 : 0;
  const unit: WrappedUnit = activeDays > 84 ? "month" : activeDays > 14 ? "week" : "day";
  const peak = busiestMoment(history.turns);
  const peakAgents = peak?.spans.length ?? 0;
  const base: WrappedReport = {
    year: WRAPPED_YEAR,
    comparedFrom: COMPARED_FROM.slice(0, 10),
    comparedTo: addDays(WRAPPED_UNTIL.slice(0, 10), -1),
    unit,
    since: first?.day ?? null,
    prompts: prompts.length,
    settledThreads: settledThreads.length,
    daily: Array.from(
      Map.groupBy(prompts, (prompt) => prompt.day),
      ([day, list]) => ({ day, prompts: list.length }),
    ),
    peakAgents,
    rankings: [],
  };
  if (!first || prompts.length < WRAPPED_MIN_PROMPTS) return base;

  const periods = splitPeriods(prompts, unit);
  const comparedFrom = Date.parse(COMPARED_FROM);
  const compared = all.filter((prompt) => prompt.sentAt >= comparedFrom);
  const startedPercent = topPercent(
    -daysBetween(`${WRAPPED_YEAR}-01-01`, first.day),
    EVERYONE.started.map((day) => -day),
    "linear",
  );

  const rankings: Array<WrappedReport["rankings"][number]> = [];
  const rank = (stat: WrappedRanking, key: EveryoneStat, value: number) => {
    const cutoffs = EVERYONE.stats[key];
    const percent = topPercent(value, cutoffs);
    if (percent === null || percent > 10) return;
    rankings.push({
      stat,
      value,
      typical: cutoffs[0]!,
      topPercent: percent,
    });
  };
  rank("agentsAtOnce", "agentsAtOnce", peakAgents);
  rank(
    "tasksHandedOff",
    "handoffs",
    history.tasks.filter((task) => task.endedAt >= comparedFrom).length,
  );
  const [busiest, second] = Array.from(
    Map.groupBy(
      prompts.filter((prompt) => prompt.sentAt >= comparedFrom),
      (prompt) => prompt.day,
    ),
  ).sort((a, b) => b[1].length - a[1].length);
  // Two equal days have no busiest one.
  if (busiest && busiest[1].length !== second?.[1].length) {
    rank("busiestDay", "busiestDay", busiest[1].length);
  }
  // Shares of a handful of prompts say nothing.
  if (compared.length >= 50) {
    const share = (matches: (prompt: (typeof compared)[number]) => boolean) =>
      compared.filter(matches).length / compared.length;
    const agentMinutes = history.turns.reduce(
      (total, turn) => total + Math.min(turn.endedAt - turn.startedAt, DAY_MS) / 60_000,
      0,
    );
    rank("agentMinutesPerPrompt", "agentMinutesPerPrompt", agentMinutes / compared.length);
    rank(
      "nightPrompts",
      "night",
      share(({ hour }) => hour < 5),
    );
    rank(
      "earlyPrompts",
      "early",
      share(({ hour }) => hour >= 5 && hour < 9),
    );
    rank(
      "weekendPrompts",
      "weekend",
      share(({ day }) => weekday(day) >= 5),
    );
    rank(
      "phonePrompts",
      "phone",
      share(({ fromPhone }) => fromPhone),
    );
  }

  const optional = {
    peak,
    families: familyShares(periods, unit),
    mainModel: mainModel(withModel),
    handoffs: handoffs(history.tasks, ownThreads),
    promptsPerDay: trend(periods, unit),
    hours: hoursOfDay(prompts),
    startedBeforePercent:
      startedPercent !== null && startedPercent <= 40
        ? Math.floor(100 - startedPercent)
        : undefined,
  };
  return {
    ...base,
    rankings: rankings.sort((a, b) => a.topPercent - b.topPercent),
    ...(Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ) as Partial<WrappedReport>),
  };
}
