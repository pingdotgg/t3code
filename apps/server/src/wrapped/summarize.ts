import type {
  WrappedComparison,
  WrappedFamily,
  WrappedModel,
  WrappedSummary,
  WrappedTrend,
  WrappedUnit,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  COMPARED_FROM,
  EVERYONE,
  type EveryoneStat,
  WRAPPED_UNTIL,
  WRAPPED_YEAR,
} from "./everyone.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface WrappedRunModel extends WrappedModel {
  /** Manifest slug, for the launch date. */
  readonly slug: string;
}

/** What Wrapped reads from the database. Times are epoch milliseconds. */
export interface WrappedHistory {
  /** Everything the user sent, answers to agents included, oldest first. */
  readonly prompts: ReadonlyArray<{
    readonly threadId: string;
    readonly sentAt: number;
    readonly fromPhone: boolean;
    /** False for answers to agents and for slash commands, which buttons also send. */
    readonly typed: boolean;
    readonly family: WrappedFamily;
    /** Null for threads imported from before runs were stored. */
    readonly model: WrappedRunModel | null;
    /** Null when the turn did not finish. */
    readonly turn: { readonly startedAt: number; readonly endedAt: number } | null;
  }>;
  readonly settledThreads: ReadonlyArray<{ readonly threadId: string; readonly settledAt: number }>;
  /** Finished provider turns in the compared days. */
  readonly turns: ReadonlyArray<{ readonly startedAt: number; readonly endedAt: number }>;
  /** Finished tasks that agents handed to other agents. */
  readonly tasks: ReadonlyArray<{
    readonly threadId: string;
    readonly endedAt: number;
    readonly from: WrappedModel | null;
    readonly to: WrappedModel | null;
  }>;
}

interface Prompt {
  readonly threadId: string;
  readonly sentAt: number;
  readonly day: string;
  readonly hour: number;
  readonly fromPhone: boolean;
  readonly family: WrappedFamily;
  readonly model: WrappedRunModel | null;
  readonly turn: { readonly startedAt: number; readonly endedAt: number } | null;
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

function median(values: ReadonlyArray<number>): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The top percent a cutoff at `index` stands for: 50% at the first, 0.1% at the last. */
const cutoffPercent = (index: number, count: number) => 50 * (0.1 / 50) ** (index / (count - 1));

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

/** Only a place in the top 10% is worth a card. */
function compare(stat: EveryoneStat, value: number): WrappedComparison | undefined {
  const cutoffs = EVERYONE.stats[stat];
  const percent = topPercent(value, cutoffs);
  return percent === null || percent > 10
    ? undefined
    : { value, typical: cutoffs[0]!, topPercent: percent };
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

function trend(
  periods: ReadonlyArray<Period>,
  unit: WrappedUnit,
  read: (period: Period) => number | null,
  options: {
    readonly round?: (value: number) => number;
    readonly minimumPeak?: number;
  } = {},
): WrappedTrend | undefined {
  const { round = Math.round, minimumPeak = 0 } = options;
  const bars = periods.map((period) => {
    const value = period.enough ? read(period) : null;
    return {
      start: period.start,
      value,
      named: value !== null && period.days.size >= PERIOD_LIMITS[unit].activeDays,
    };
  });
  const candidates = bars.filter((bar) => bar.named);
  if (candidates.length < 3) return undefined;
  const peak = candidates.reduce((top, bar) => (bar.value! > top.value! ? bar : top));
  if (peak.value! < minimumPeak) return undefined;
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

/** Threads settled in each period. A count needs no minimum, unlike the averages in `trend`. */
function settledTrend(
  settledOn: ReadonlyArray<string>,
  unit: WrappedUnit,
): WrappedTrend | undefined {
  if (settledOn.length < 20) return undefined;
  const days = settledOn.toSorted();
  const byStart = Map.groupBy(days, (day) => periodStart(day, unit));
  const bars = periodStarts(days[0]!, days.at(-1)!, unit).map((start) => ({
    start,
    value: byStart.get(start)?.length ?? 0,
  }));
  // Settling old threads long after the last prompt can span more bars than fit.
  if (bars.length < 3 || bars.length > 15) return undefined;
  const peak = bars.reduce((top, bar, index) => (bar.value > bars[top]!.value ? index : top), 0);
  return { bars, peak, latest: bars.length - 1, changedFrom: null };
}

/** Most spans open at the same moment, counting each `key` once. */
function mostAtOnce(
  spans: ReadonlyArray<{ readonly startedAt: number; readonly endedAt: number; key: unknown }>,
): number {
  const events = spans
    .flatMap((span) => [
      { at: span.startedAt, change: 1, key: span.key },
      { at: span.endedAt, change: -1, key: span.key },
    ])
    .sort((a, b) => a.at - b.at || a.change - b.change);
  const open = new Map<unknown, number>();
  let most = 0;
  for (const { change, key } of events) {
    const count = (open.get(key) ?? 0) + change;
    if (count > 0) open.set(key, count);
    else open.delete(key);
    most = Math.max(most, open.size);
  }
  return most;
}

const turnMinutes = (prompts: ReadonlyArray<Prompt>) =>
  prompts.flatMap(({ turn }) => (turn ? [(turn.endedAt - turn.startedAt) / 60_000] : []));

function familyShares(
  periods: ReadonlyArray<Period>,
  unit: WrappedUnit,
): WrappedSummary["families"] {
  if (periods.filter((period) => period.enough).length < (unit === "month" ? 2 : 3))
    return undefined;
  return periods.map(({ start, prompts, enough }) => {
    const share = (family: WrappedFamily) =>
      prompts.filter((prompt) => prompt.family === family).length / prompts.length;
    return {
      start,
      shares: enough
        ? {
            claude: share("claude"),
            codex: share("codex"),
            gemini: share("gemini"),
            other: share("other"),
          }
        : null,
    };
  });
}

type ModelPrompt = Prompt & { readonly model: WrappedRunModel };

const plainModel = ({ name, family }: WrappedModel): WrappedModel => ({ name, family });

function mainModel(prompts: ReadonlyArray<ModelPrompt>): WrappedSummary["mainModel"] {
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
    model: plainModel(list[0]!.model),
    days: list.length,
  })).sort((a, b) => b.days - a.days);
  if (days.length < 5 || ranking.length < 2) return undefined;
  return { days: days.map(({ day, model }) => ({ day, model: model.name })), ranking };
}

function launches(prompts: ReadonlyArray<ModelPrompt>): WrappedSummary["launches"] {
  const first = prompts[0];
  if (!first) return undefined;
  const tried = Array.from(
    Map.groupBy(prompts, (prompt) => prompt.model.slug).values(),
    ([prompt]) => prompt!,
  ).flatMap(({ model, sentAt }) => {
    const launched = EVERYONE.launched[model.slug];
    const launchedAt = launched === undefined ? Number.NaN : Date.parse(`${launched}:00:00Z`);
    // Models from before the first stored run were all "late", which says nothing.
    if (!(launchedAt >= first.sentAt)) return [];
    const after = sentAt - launchedAt;
    // The launch hour is when many people already had it, so the first few are not early.
    const daysAfter =
      after > -3 * HOUR_MS ? Math.max(0, Math.floor(after / DAY_MS)) : -Math.ceil(-after / DAY_MS);
    return [{ model: plainModel(model), daysAfter, launchedAt }];
  });
  if (tried.length < 4) return undefined;
  return tried
    .sort((a, b) => a.launchedAt - b.launchedAt || a.daysAfter - b.daysAfter)
    .map(({ model, daysAfter }) => ({ model, daysAfter }));
}

function modelTurns(prompts: ReadonlyArray<ModelPrompt>): WrappedSummary["modelTurns"] {
  const timed = Array.from(
    Map.groupBy(prompts, (prompt) => prompt.model.name).values(),
    (list) => ({
      model: plainModel(list[0]!.model),
      minutes: turnMinutes(list),
    }),
  )
    .filter(({ minutes }) => minutes.length >= 30)
    .sort((a, b) => b.minutes.length - a.minutes.length)
    // More rows than this do not fit on a phone.
    .slice(0, 7)
    .map(({ model, minutes }) => ({ model, minutes: median(minutes) }));
  const [most, second] = timed;
  if (timed.length < 3 || !most || !second) return undefined;
  const models = timed.toSorted((a, b) => b.minutes - a.minutes);
  const [slower, faster] = [models.indexOf(most), models.indexOf(second)].sort((a, b) => a - b);
  return { models, slower: slower!, faster: faster! };
}

function handoffs(
  tasks: WrappedHistory["tasks"],
  ownThreads: ReadonlySet<string>,
): WrappedSummary["handoffs"] {
  // A model that starts copies of itself would hide who works with whom.
  const between = tasks.flatMap(({ threadId, from, to }) =>
    ownThreads.has(threadId) && from && to && from.name !== to.name ? [{ from, to }] : [],
  );
  if (between.length < 50) return undefined;
  return Array.from(
    Map.groupBy(between, ({ from, to }) => `${from.name}\n${to.name}`).values(),
    (list) => ({
      from: plainModel(list[0]!.from),
      to: plainModel(list[0]!.to),
      tasks: list.length,
    }),
  )
    .sort((a, b) => b.tasks - a.tasks)
    .filter((pair) => pair.tasks >= between.length * 0.02)
    .slice(0, 10);
}

function hoursOfDay(prompts: ReadonlyArray<Prompt>): WrappedSummary["hours"] {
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
  if (prompts.length < 100 || quiet.length < 3) return undefined;
  const stretch = Array.from({ length: quiet.length }, (_, index) => (quiet.from + index) % 24);
  return {
    prompts: hours,
    busiest: hours.indexOf(Math.max(...hours)),
    quiet: {
      ...quiet,
      prompts: stretch.reduce((total, hour) => total + at(hour), 0),
      daytime: stretch.filter((hour) => hour >= 8 && hour < 22).length >= 2,
    },
  };
}

/** Builds a machine's Wrapped. Pure, so the sentences and charts can be checked without a server. */
export function summarizeWrapped(history: WrappedHistory, timeZone: string): WrappedSummary {
  const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone });
  const hourFormat = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    hourCycle: "h23",
  });
  const hourOf = (at: number) => Number(hourFormat.format(at));
  // Late nights belong to the evening before, so a day starts at 6 AM.
  const dayOf = (at: number) => addDays(dayFormat.format(at), hourOf(at) < 6 ? -1 : 0);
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
  const settledThreads = history.settledThreads.filter(({ threadId }) => ownThreads.has(threadId));
  const withModel = prompts.flatMap((prompt): ModelPrompt[] =>
    prompt.model === null ? [] : [{ ...prompt, model: prompt.model }],
  );

  const activeDays = first ? daysBetween(first.day, prompts.at(-1)!.day) + 1 : 0;
  const unit: WrappedUnit = activeDays > 84 ? "month" : activeDays > 14 ? "week" : "day";
  const base = {
    year: WRAPPED_YEAR,
    comparedFrom: COMPARED_FROM.slice(0, 10),
    comparedTo: addDays(WRAPPED_UNTIL.slice(0, 10), -1),
    unit,
    since: first?.day ?? null,
    prompts: prompts.length,
    settledThreads: settledThreads.length,
    models: new Set(withModel.map((prompt) => prompt.model.name)).size,
  };
  if (!first || prompts.length < 20) return base;

  const periods = splitPeriods(prompts, unit);
  // A turn that runs past 6 AM counts on both days.
  const turnsByDay = Map.groupBy(
    prompts.flatMap(({ day, turn, threadId }) =>
      turn
        ? [...new Set([day, dayOf(turn.endedAt)])].map((on) => ({ ...turn, on, key: threadId }))
        : [],
    ),
    (turn) => turn.on,
  );
  const startedPercent = topPercent(
    -daysBetween(`${WRAPPED_YEAR}-01-01`, dayFormat.format(first.sentAt)),
    EVERYONE.started.map((day) => -day),
    "linear",
  );

  const compared = all.filter((prompt) => prompt.sentAt >= Date.parse(COMPARED_FROM));
  const share = (matches: (prompt: (typeof compared)[number]) => boolean) =>
    compared.filter(matches).length / compared.length;
  const [busiest, second] = Array.from(
    Map.groupBy(
      prompts.filter((prompt) => prompt.sentAt >= Date.parse(COMPARED_FROM)),
      (prompt) => prompt.day,
    ),
  ).sort((a, b) => b[1].length - a[1].length);
  const busiestDay =
    busiest && busiest[1].length !== second?.[1].length
      ? compare("busiestDay", busiest[1].length)
      : undefined;
  const agentMinutes = history.turns.reduce(
    (total, turn) => total + Math.min(turn.endedAt - turn.startedAt, DAY_MS) / 60_000,
    0,
  );
  const tasksHandedOff = history.tasks.filter(
    (task) => task.endedAt >= Date.parse(COMPARED_FROM),
  ).length;
  // Shares of a handful of prompts say nothing.
  const habits = compared.length >= 50;

  const optional = {
    families: familyShares(periods, unit),
    mainModel: mainModel(withModel),
    handoffs: handoffs(history.tasks, ownThreads),
    launches: launches(withModel),
    modelTurns: modelTurns(withModel),
    promptsPerDay: trend(periods, unit, (period) => period.prompts.length / period.days.size),
    threadsAtOnce: trend(
      periods,
      unit,
      (period) =>
        median(Array.from(period.days.keys(), (day) => mostAtOnce(turnsByDay.get(day) ?? []))),
      { minimumPeak: 3 },
    ),
    // One day has too few turns to call one typical.
    turnMinutes:
      unit === "day"
        ? undefined
        : trend(
            periods,
            unit,
            (period) => {
              const minutes = turnMinutes(period.prompts);
              return minutes.length < 5 ? null : median(minutes);
            },
            { round: (value) => (value < 10 ? Math.round(value * 10) / 10 : Math.round(value)) },
          ),
    threadsSettled: settledTrend(
      settledThreads.map(({ settledAt }) => dayOf(settledAt)),
      unit,
    ),
    hours: hoursOfDay(prompts),
    startedBeforePercent:
      startedPercent !== null && startedPercent <= 40
        ? Math.floor(100 - startedPercent)
        : undefined,
    busiestDay: busiest && busiestDay && { day: busiest[0], ...busiestDay },
    agentMinutesPerPrompt: habits
      ? compare("agentMinutesPerPrompt", agentMinutes / compared.length)
      : undefined,
    agentsAtOnce: compare(
      "agentsAtOnce",
      mostAtOnce(history.turns.map((turn, index) => ({ ...turn, key: index }))),
    ),
    tasksHandedOff: compare("handoffs", tasksHandedOff),
    nightPrompts: habits
      ? compare(
          "night",
          share(({ hour }) => hour < 5),
        )
      : undefined,
    earlyPrompts: habits
      ? compare(
          "early",
          share(({ hour }) => hour >= 5 && hour < 9),
        )
      : undefined,
    weekendPrompts: habits
      ? compare(
          "weekend",
          share(({ day }) => weekday(day) >= 5),
        )
      : undefined,
    phonePrompts: habits
      ? compare(
          "phone",
          share(({ fromPhone }) => fromPhone),
        )
      : undefined,
  } satisfies { [Key in keyof WrappedSummary]?: WrappedSummary[Key] | undefined };

  // The wire schema omits a missing part instead of sending undefined.
  return Object.assign(
    base,
    Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  );
}
