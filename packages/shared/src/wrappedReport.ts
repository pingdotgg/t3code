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
import type { WrappedMachines } from "./wrappedMachines.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const DRIVER_FAMILY: Readonly<Record<string, WrappedFamily>> = {
  claudeAgent: "claude",
  codex: "codex",
  antigravity: "gemini",
  cursor: "cursor",
  grok: "cursor",
  opencode: "opencode",
  kiro: "kiro",
  muse: "muse",
  pi: "pi",
  fx: "fx",
};

/**
 * What to call the models of providers with no public list to check a name against. An account can
 * list early-access ones, and people share Wrapped, so these go by the provider's own name.
 */
export const WRAPPED_VENDOR_NAMES: Readonly<Record<string, string>> = {
  cursor: "Grok Build",
  grok: "Grok Build",
  kiro: "Kiro",
  muse: "Muse Code",
};

/** The retired Grok driver lists no models, so everything it ran goes by its vendor's name. */
export const retiredVendorName = (driver: string | null) =>
  driver === "grok" ? WRAPPED_VENDOR_NAMES[driver] : undefined;

/**
 * The models OpenCode publishes for Go, by the id after `opencode-go/`. OpenCode's own list holds
 * whatever the user configured, so it is not read for names. A faster, free or contributor
 * variant goes by its model's name.
 */
export const WRAPPED_OPENCODE_GO_NAMES: Readonly<Record<string, string>> = {
  "beam-contributor": "Beam Contributor",
  "beam-free": "Beam Free",
  "cat-jam-free": "Cat Jam Free",
  "claude-haiku-5-5": "Haiku 5.5",
  "crouton-alpha-free": "Crouton Alpha Free",
  "deepseek-v4-flash": "DeepSeek V4 Flash",
  "deepseek-v4-pro": "DeepSeek V4 Pro",
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4.1-flash-fast": "DeepSeek V4.1 Flash",
  "gemini-4-argon": "Gemini 4 Argon",
  "gemini-4-argon-contributor": "Gemini 4 Argon",
  "glm-5.2": "GLM-5.2",
  "glm-5.3": "GLM-5.3",
  "glm-5.3-fast": "GLM-5.3",
  "glm-5.3-flash": "GLM-5.3-Flash",
  "glm-5.4": "GLM-5.4",
  "gpt-5.6-luna": "GPT-5.6 Luna",
  "gpt-6-luna": "GPT-6 Luna",
  "grok-4.7": "Grok 4.7",
  "hungerg-free": "HungerG Free",
  hy3: "Hy3",
  hy4: "Hy4",
  "hy4-flash": "Hy4.1 flash",
  "hy4-preview": "Hy4 preview",
  "iceman-contributor-free": "Iceman Contributor Free",
  "kimi-k3": "Kimi K3",
  "kimi-k3.1-pro": "Kimi K3.1 Pro",
  "kimi-k3.1-pro-fast": "Kimi K3.1 Pro",
  "kimi-k3.2-flash": "Kimi K3.2 Flash",
  "longcat-2.0": "LongCat-2.0",
  "longcat-2.5": "LongCat-2.5",
  "longcat-2.5-free": "LongCat-2.5",
  "longcat-2.5-preview-free": "LongCat 2.5 Preview Free",
  "mimo-v2.5": "MiMo V2.5",
  "mimo-v2.5-pro": "MiMo V2.5 Pro",
  "mimo-v2.6-flash": "MiMo-V2.6-Flash",
  "mimo-v2.6-pro": "MiMo-V2.6-Pro",
  "minimax-m2.7": "MiniMax-M2.7",
  "minimax-m3": "MiniMax-M3",
  "minimax-m3.1-flash": "MiniMax M3.1 Flash",
  "minimax-m3.1-flash-free": "MiniMax M3.1 Flash",
  "minimax-m4": "MiniMax M4",
  "muse-ember-1.1": "Muse Ember 1.1",
  "muse-ember-1.1-free": "Muse Ember 1.1",
  "muse-spark-1.2-contributor": "Muse Spark 1.2 Contributor",
  "muse-spark-1.3-contributor": "Muse Spark 1.3 Contributor",
  "qwen3.7-plus": "Qwen3.7 Plus",
  "qwen3.8-flash": "Qwen3.8 Flash",
  "qwen3.8-max": "Qwen3.8 Max",
  "qwen4-max": "Qwen4 Max",
  "space-bunny": "Space Bunny",
  "step-5": "Step 5",
  "step-5-preview": "Step 5 Preview",
  "step-5-preview-free": "Step 5 Preview",
  "subq-savant-1.4": "SubQ Savant 1.4",
  "subq-savant-1.4-free": "SubQ Savant 1.4",
  "subq-savant-1.5": "SubQ Savant 1.5",
};

/** Every id of an OpenCode Go model with its name. */
export const wrappedOpencodeGoModels = () =>
  Object.entries(WRAPPED_OPENCODE_GO_NAMES).map(
    ([id, name]) => [`opencode-go/${id}`, name] as const,
  );

export function wrappedFamilyOf(driver: string | null, model: string): WrappedFamily {
  if (/claude/i.test(model)) return "claude";
  if (/gemini/i.test(model)) return "gemini";
  if (/gpt|codex/i.test(model)) return "codex";
  if (/grok/i.test(model)) return "cursor";
  if (/muse/i.test(model)) return "muse";
  return (driver !== null && DRIVER_FAMILY[driver]) || "other";
}

/**
 * "Claude Opus 5.5" and "Gemini 3.8 Flash (High)" are "Opus 5.5" and "Gemini 3.8 Flash" here.
 * Codex's own list has "GPT-6.3-Astra" for what the manifest calls "GPT-6.3 Astra", and
 * Antigravity's has "Gemini Neon" for "Gemini 4 Neon".
 */
export const wrappedModelName = (name: string) =>
  name
    .replace(/^Claude /u, "")
    .replace(/ \((?:Minimal|Low|Medium|High|Max)\)$/u, "")
    .replace(/^Gemini Neon$/u, "Gemini 4 Neon")
    .replace(
      /^(GPT-[\d.]+)((?:-[A-Z][a-z]+)+)$/u,
      (_, version: string, rest: string) => version + rest.replaceAll("-", " "),
    );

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

/** A job title for the person's year, from their rarest place or else from what they do most. */
export type WrappedTitle =
  | "airTrafficController"
  | "middleManager"
  | "absenteeBoss"
  | "speedrunner"
  | "nightShift"
  | "openingShift"
  | "weekendWarrior"
  | "remoteWorker"
  | "freeAgent"
  | "regular";

const RANKING_TITLE: Readonly<Record<WrappedRanking, WrappedTitle>> = {
  agentsAtOnce: "airTrafficController",
  tasksHandedOff: "middleManager",
  agentMinutesPerPrompt: "absenteeBoss",
  busiestDay: "speedrunner",
  nightPrompts: "nightShift",
  earlyPrompts: "openingShift",
  weekendPrompts: "weekendWarrior",
  phonePrompts: "remoteWorker",
};

/** With fewer prompts than this, the longest thread is an ordinary one. */
const LONG_THREAD_PROMPTS = 40;

/** A break is long enough to have left the computer and short enough to be one absence. */
const BREAK_HOURS = { least: 3, most: 16 };
/** A run open for longer than this may be waiting for an answer, so it does not count as work. */
const LONGEST_WORKING_RUN_HOURS = 3;
/** Someone whose quickest try took longer than this was in no hurry. */
const QUICK_TRY_HOURS = 72;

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
  /** The thread with the most prompts, and how many each of its days got. */
  readonly longestThread?: {
    readonly threadId: string;
    readonly prompts: number;
    readonly days: ReadonlyArray<{ readonly day: string; readonly prompts: number }>;
  };
  /** The break between two prompts in which agents worked the most, and their runs inside it. */
  readonly away?: Span & {
    readonly agentHours: number;
    readonly spans: ReadonlyArray<Span & { readonly threadId: string }>;
  };
  /** The day agents worked the most hours between them, only when that is more than a day has. */
  readonly workday?: {
    readonly day: string;
    readonly agentHours: number;
    /** Longest first. */
    readonly threads: ReadonlyArray<{ readonly threadId: string; readonly hours: number }>;
  };
  /** New models and the first prompt each one got, quickest first. */
  readonly launches?: ReadonlyArray<{
    readonly model: WrappedModel;
    readonly launchedAt: number;
    readonly triedAt: number;
  }>;
  /** API-price USD from T3 Code's own turns, only when at least $20 was priced. */
  readonly spend?: {
    /** Earliest priced day (`YYYY-MM-DD`). */
    readonly since: string;
    /** Latest priced day. Agents can go on after the last prompt. */
    readonly until: string;
    readonly totalUsd: number;
    /** Top priced models (up to 3), most first. */
    readonly models: ReadonlyArray<{ readonly model: WrappedModel; readonly usd: number }>;
    /** Everything beyond the top 3 models (including unlisted models). */
    readonly restUsd: number;
    /** What the compared days cost, and its place among everyone's T3 Code spend if in the top 10%. */
    readonly recentUsd: number;
    readonly topPercent?: number;
    /** Single highest-spend day across all machines. */
    readonly peakDay?: { readonly day: string; readonly usd: number };
    /** Set when one family led prompts in the priced window while another took the majority of spend. */
    readonly contrast?: {
      readonly promptFamily: WrappedFamily;
      readonly spendFamily: WrappedFamily;
      readonly spendShare: number;
    };
  };
  /** The same spend by machine, beside what the agents there cost in every tool. */
  readonly machines?: WrappedMachines;
  readonly title: WrappedTitle;
}

interface Span {
  readonly startedAt: number;
  readonly endedAt: number;
}

interface Turn extends Span {
  readonly threadId: string;
  /** Read from an older server, which does not tell when a person steered a running agent. */
  readonly mayHidePrompts: boolean;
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

interface SpendItem {
  readonly threadId: string;
  readonly model: WrappedModel | undefined;
  readonly usd: number;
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
      .map(({ startedAt, endedAt }) => ({ startedAt, endedAt }))
      .sort((a, b) => a.startedAt - b.startedAt),
  };
}

const workingRuns = (turns: ReadonlyArray<Turn>) =>
  turns.filter(
    ({ startedAt, endedAt }) => endedAt - startedAt <= LONGEST_WORKING_RUN_HOURS * HOUR_MS,
  );

function busiestBreak(
  prompts: ReadonlyArray<Sent>,
  turns: ReadonlyArray<Turn>,
): WrappedReport["away"] {
  let best: WrappedReport["away"];
  for (let index = 1; index < prompts.length; index += 1) {
    const startedAt = prompts[index - 1]!.sentAt;
    const endedAt = prompts[index]!.sentAt;
    const length = (endedAt - startedAt) / HOUR_MS;
    if (length < BREAK_HOURS.least || length > BREAK_HOURS.most) continue;
    const during = turns.filter((turn) => turn.endedAt > startedAt && turn.startedAt < endedAt);
    if (during.some((run) => run.mayHidePrompts)) continue;
    const spans = workingRuns(during)
      .map((run) => ({
        startedAt: Math.max(run.startedAt, startedAt),
        endedAt: Math.min(run.endedAt, endedAt),
        threadId: run.threadId,
      }))
      .sort((a, b) => a.startedAt - b.startedAt);
    const agentHours =
      spans.reduce((total, span) => total + span.endedAt - span.startedAt, 0) / HOUR_MS;
    // Less work than time away is nothing to tell.
    if (agentHours > length && agentHours > (best?.agentHours ?? 0)) {
      best = { startedAt, endedAt, agentHours, spans };
    }
  }
  return best;
}

/** Each day from `from` to `to` and when it ends. Asking for the day of every run would be slow. */
function daysOf(from: number, to: number, dayOf: (at: number) => string) {
  // Every time zone starts its days on a quarter of an hour, and no day has more than 25 hours.
  const quarterMs = HOUR_MS / 4;
  const days: Array<{ readonly day: string; readonly endsAt: number }> = [];
  for (let at = from; at < to; at = days.at(-1)!.endsAt) {
    const day = dayOf(at);
    let same = Math.floor(at / quarterMs);
    let next = same + 101;
    while (next - same > 1) {
      const middle = Math.floor((same + next) / 2);
      if (dayOf(middle * quarterMs) === day) same = middle;
      else next = middle;
    }
    days.push({ day, endsAt: next * quarterMs });
  }
  return days;
}

function busiestWorkday(
  runs: ReadonlyArray<Turn>,
  dayOf: (at: number) => string,
): WrappedReport["workday"] {
  const first = runs.reduce((least, { startedAt }) => Math.min(least, startedAt), Infinity);
  const last = runs.reduce((most, { endedAt }) => Math.max(most, endedAt), 0);
  const days = daysOf(first, last, dayOf).map((day) => ({
    ...day,
    agentHours: 0,
    threads: new Map<string, number>(),
  }));
  for (const { threadId, startedAt, endedAt } of runs) {
    let from = startedAt;
    for (const entry of days) {
      if (from >= endedAt) break;
      if (from >= entry.endsAt) continue;
      const to = Math.min(endedAt, entry.endsAt);
      const hours = (to - from) / HOUR_MS;
      entry.agentHours += hours;
      entry.threads.set(threadId, (entry.threads.get(threadId) ?? 0) + hours);
      from = to;
    }
  }
  const best = days.reduce<(typeof days)[number] | undefined>(
    (top, entry) => (entry.agentHours > (top?.agentHours ?? 0) ? entry : top),
    undefined,
  );
  if (!best || Math.round(best.agentHours) <= 24) return undefined;
  return {
    day: best.day,
    agentHours: best.agentHours,
    threads: Array.from(best.threads, ([threadId, hours]) => ({ threadId, hours })).sort(
      (a, b) => b.hours - a.hours,
    ),
  };
}

/** A model's id in `EVERYONE.launched`: "Opus 5.5" is "claude-opus-5-5". */
const launchId = ({ name, family }: WrappedModel) => {
  const id = name.toLowerCase().replaceAll(" ", "-");
  return family === "claude" ? `claude-${id.replaceAll(".", "-")}` : id;
};

function launches(prompts: ReadonlyArray<Sent>): WrappedReport["launches"] {
  const tried = new Map<string, { readonly model: WrappedModel; readonly triedAt: number }>();
  // T3 Code did not always store which model a prompt went to.
  let knownFrom = Infinity;
  for (const { model, sentAt } of prompts) {
    if (model === undefined) continue;
    knownFrom = Math.min(knownFrom, sentAt);
    const id = launchId(model);
    if (!tried.has(id)) tried.set(id, { model, triedAt: sentAt });
  }
  const list = Object.entries(EVERYONE.launched)
    .flatMap(([id, hour]) => {
      const first = tried.get(id);
      const launchedAt = Date.parse(`${hour}:00:00.000Z`);
      // Someone with early access did not wait for the launch.
      return first && launchedAt >= knownFrom && first.triedAt >= launchedAt
        ? [{ ...first, launchedAt }]
        : [];
    })
    .sort((a, b) => a.triedAt - a.launchedAt - (b.triedAt - b.launchedAt));
  const quickest = list[0];
  return list.length >= 2 && quickest!.triedAt - quickest!.launchedAt <= QUICK_TRY_HOURS * HOUR_MS
    ? list
    : undefined;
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

export interface SpendCopy<T> {
  readonly threadId: string;
  /** Undefined for models the machine could not name. */
  readonly name: string | undefined;
  readonly provider: string;
  readonly usd: number;
  readonly of: T;
}

const cents = (usd: number) => Math.round(usd * 100);

/**
 * What threads cost, from every machine's copy. A thread moved between machines is on both, and
 * each model counts where it cost more. Machines on different versions do not name the same
 * models, so one machine's unnamed sum only counts beyond what the others name and it does not.
 */
export function mergeSpendCopies<T>(
  machines: ReadonlyArray<ReadonlyArray<SpendCopy<T>>>,
): ReadonlyArray<SpendCopy<T>> {
  const named = new Map<string, Map<string, SpendCopy<T>>>();
  const unnamed: Array<{ key: string; copy: SpendCopy<T>; own: ReadonlySet<string> }> = [];
  for (const copies of machines) {
    const groups = Map.groupBy(copies, ({ threadId, provider }) => `${threadId}\n${provider}`);
    for (const [key, group] of groups) {
      const known = named.get(key) ?? new Map<string, SpendCopy<T>>();
      named.set(key, known);
      const own = new Set<string>();
      let rest: SpendCopy<T> | undefined;
      for (const copy of group) {
        if (copy.name === undefined) {
          rest = rest ? { ...rest, usd: rest.usd + copy.usd } : copy;
          continue;
        }
        own.add(copy.name);
        const other = known.get(copy.name);
        if (!other || copy.usd > other.usd) known.set(copy.name, copy);
      }
      if (rest) unnamed.push({ key, copy: rest, own });
    }
  }
  const rest = new Map<string, SpendCopy<T>>();
  for (const { key, copy, own } of unnamed) {
    let elsewhere = 0;
    for (const [name, { usd }] of named.get(key) ?? []) if (!own.has(name)) elsewhere += usd;
    const usd = cents(copy.usd - elsewhere) / 100;
    if (usd > (rest.get(key)?.usd ?? 0)) rest.set(key, { ...copy, usd });
  }
  return [
    ...Array.from(named.values()).flatMap((group) => Array.from(group.values())),
    ...rest.values(),
  ];
}

/** Every machine's events in one list. A thread moved between machines can be on both. */
function mergeHistories(histories: ReadonlyArray<WrappedHistory>) {
  const prompts: Sent[] = [];
  const settled = new Map<string, number>();
  const turns: Turn[] = [];
  const tasks: Task[] = [];
  const spendCopies: Array<ReadonlyArray<SpendCopy<SpendItem>>> = [];
  const spendByThreadDay = new Map<string, { readonly dayMs: number; readonly usd: number }>();
  let spendSince = Infinity;
  const dedupe = histories.length > 1;
  // Only another machine's copy is a duplicate: one machine can have two events at one moment.
  const seen = dedupe ? new Set<string>() : null;
  for (const history of histories) {
    const own = dedupe ? new Set<string>() : null;
    const isNew = (...parts: ReadonlyArray<string | number>) => {
      if (!seen || !own) return true;
      const key = parts.join(" ");
      own.add(key);
      return !seen.has(key);
    };
    const thread = (index: number) => history.threads[index] ?? "";
    // Older servers and years saved earlier can spell a model another way.
    const models = history.models.map(({ name, family }) => ({
      name: wrappedModelName(name),
      family,
    }));
    const model = (index: number | undefined) => (index === undefined ? undefined : models[index]);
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
      if (isNew("turn", thread(t), startedAt, endedAt)) {
        const mayHidePrompts = history.fromThreads === 1;
        turns.push({ threadId: thread(t), startedAt, endedAt, mayHidePrompts });
      }
    }
    for (const { t, at, from, to } of history.tasks) {
      if (!isNew("task", thread(t), at)) continue;
      tasks.push({ threadId: thread(t), endedAt: at, from: model(from), to: model(to) });
    }
    if (history.spend) {
      if (history.spend.since > 0 && history.spend.since < spendSince) {
        spendSince = history.spend.since;
      }
      spendCopies.push(
        history.spend.items.map((item) => {
          const [threadId, named] = [thread(item.t), model(item.m)];
          return {
            threadId,
            name: named?.name,
            provider: item.d ?? "",
            usd: item.usd,
            of: { threadId, model: named, usd: item.usd },
          };
        }),
      );
      for (const [t, dayMs, usd] of history.spend.byDay ?? []) {
        const key = `${thread(t)}\n${dayMs}`;
        const existing = spendByThreadDay.get(key);
        if (!existing || usd > existing.usd) {
          spendByThreadDay.set(key, { dayMs, usd });
        }
      }
    }
    if (seen && own) {
      for (const key of own) seen.add(key);
    }
  }
  return {
    prompts: prompts.sort((a, b) => a.sentAt - b.sentAt),
    settled: Array.from(settled, ([threadId, settledAt]) => ({ threadId, settledAt })),
    turns,
    tasks,
    spend: mergeSpendCopies(spendCopies).map(({ of, usd }) => ({ ...of, usd })),
    spendByDay: Array.from(spendByThreadDay.values()),
    spendSince: Number.isFinite(spendSince) ? spendSince : null,
  };
}

const MIN_SPEND_USD = 20;
const COMPARED_FROM_MS = Date.parse(COMPARED_FROM);

function spendReport(
  items: ReadonlyArray<SpendItem>,
  byDay: ReadonlyArray<{ readonly dayMs: number; readonly usd: number }>,
  sinceAt: number | null,
  prompts: ReadonlyArray<Prompt>,
  dayOf: (at: number) => string,
): WrappedReport["spend"] {
  if (sinceAt === null || items.length === 0) return undefined;
  let totalUsd = 0;
  let unlistedUsd = 0;
  const byModel = new Map<string, { model: WrappedModel; usd: number }>();
  const byFamily = new Map<WrappedFamily, number>();
  for (const item of items) {
    totalUsd += item.usd;
    if (!item.model) {
      unlistedUsd += item.usd;
      continue;
    }
    const existing = byModel.get(item.model.name);
    if (existing) existing.usd += item.usd;
    else byModel.set(item.model.name, { model: item.model, usd: item.usd });
    byFamily.set(item.model.family, (byFamily.get(item.model.family) ?? 0) + item.usd);
  }
  if (totalUsd < MIN_SPEND_USD) return undefined;
  const sorted = Array.from(byModel.values()).sort((a, b) => b.usd - a.usd);
  const topModels = sorted.slice(0, 3);
  const restUsd = sorted.slice(3).reduce((sum, entry) => sum + entry.usd, unlistedUsd);

  // Only compare prompt leader vs spend leader inside the priced window.
  const windowPrompts = prompts.filter((prompt) => prompt.sentAt >= sinceAt);
  const [topPromptFamily] = Array.from(
    Map.groupBy(windowPrompts, (prompt) => prompt.family),
    ([family, list]) => ({ family, count: list.length }),
  ).sort((a, b) => b.count - a.count);
  const [topSpendFamily] = Array.from(byFamily, ([family, usd]) => ({ family, usd })).sort(
    (a, b) => b.usd - a.usd,
  );
  const spendShare = topSpendFamily ? topSpendFamily.usd / totalUsd : 0;
  const contrast =
    topPromptFamily &&
    topSpendFamily &&
    topPromptFamily.family !== topSpendFamily.family &&
    // Other providers have no name to put in the sentence.
    topPromptFamily.family !== "other" &&
    topSpendFamily.family !== "other" &&
    spendShare >= 0.55
      ? {
          promptFamily: topPromptFamily.family,
          spendFamily: topSpendFamily.family,
          spendShare,
        }
      : undefined;

  const dailySpend = new Map<string, number>();
  for (const { dayMs, usd } of byDay) {
    // UTC day start maps directly to its YYYY-MM-DD date.
    const day = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(dayMs));
    dailySpend.set(day, (dailySpend.get(day) ?? 0) + usd);
  }
  const [peakDayEntry] = Array.from(dailySpend, ([day, usd]) => ({ day, usd })).sort(
    (a, b) => b.usd - a.usd,
  );
  const peakDay = peakDayEntry && peakDayEntry.usd >= 1 ? peakDayEntry : undefined;

  const recentUsd = byDay.reduce(
    (total, { dayMs, usd }) => (dayMs >= COMPARED_FROM_MS ? total + usd : total),
    0,
  );
  const place = topPercent(recentUsd, EVERYONE.stats.spend);

  return {
    since: dayOf(sinceAt),
    until: Array.from(dailySpend.keys()).reduce((a, b) => (b > a ? b : a), dayOf(sinceAt)),
    recentUsd,
    ...(place !== null && place <= 10 ? { topPercent: place } : {}),
    totalUsd,
    models: topModels,
    restUsd,
    ...(peakDay ? { peakDay } : {}),
    ...(contrast ? { contrast } : {}),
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
  // Every IANA timezone offset is a multiple of 15 minutes, so timestamps in the same 15-minute
  // bucket share one local (day, hour). Memoizing avoids tens of thousands of Intl calls.
  const QUARTER_HOUR_MS = 900_000;
  const bucketCache = new Map<number, { readonly day: string; readonly hour: number }>();
  const localOf = (at: number) => {
    const bucket = Math.floor(at / QUARTER_HOUR_MS);
    const hit = bucketCache.get(bucket);
    if (hit !== undefined) return hit;
    const hour = Number(hourFormat.format(at));
    // Late nights belong to the evening before, so a day starts at 6 AM. None is before January 1.
    const rawDay = addDays(formatUsageDay(dayFormat, at), hour < 6 ? -1 : 0);
    const entry = { day: rawDay < FIRST_DAY ? FIRST_DAY : rawDay, hour };
    bucketCache.set(bucket, entry);
    return entry;
  };
  const dayOf = (at: number) => localOf(at).day;
  const all = history.prompts.map((prompt) => {
    const { day, hour } = localOf(prompt.sentAt);
    return { ...prompt, day, hour };
  });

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
    title: "regular",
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

  const [longest] = Array.from(Map.groupBy(prompts, (prompt) => prompt.threadId)).sort(
    (a, b) => b[1].length - a[1].length,
  );
  rankings.sort((a, b) => a.topPercent - b.topPercent);
  const runs = workingRuns(history.turns);
  const families = new Set(prompts.map((prompt) => prompt.family));
  const hours = hoursOfDay(prompts);

  const optional = {
    peak,
    longestThread:
      longest && longest[1].length >= LONG_THREAD_PROMPTS
        ? {
            threadId: longest[0],
            prompts: longest[1].length,
            days: Array.from(
              Map.groupBy(longest[1], (prompt) => prompt.day),
              ([day, sent]) => ({ day, prompts: sent.length }),
            ),
          }
        : undefined,
    away: busiestBreak(compared, history.turns),
    workday: busiestWorkday(runs, dayOf),
    launches: launches(prompts),
    spend: spendReport(history.spend, history.spendByDay, history.spendSince, prompts, dayOf),
    families: familyShares(periods, unit),
    mainModel: mainModel(withModel),
    handoffs: handoffs(history.tasks, ownThreads),
    promptsPerDay: trend(periods, unit),
    hours,
    startedBeforePercent:
      startedPercent !== null && startedPercent <= 40
        ? Math.floor(100 - startedPercent)
        : undefined,
  };
  return {
    ...base,
    rankings,
    title: rankings[0]
      ? RANKING_TITLE[rankings[0].stat]
      : families.size >= 3
        ? "freeAgent"
        : "regular",
    ...(Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ) as Partial<WrappedReport>),
  };
}
