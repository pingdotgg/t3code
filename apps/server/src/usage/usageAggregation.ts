// oxlint-disable effecttsgo/global-date -- pure aggregation that formats record timestamps with Date and Intl; it never reads the current time
import type {
  UsageBucket,
  UsageCategoryCost,
  UsageDay,
  UsageModelFilter,
  UsageModelSelector,
  UsageResolution,
  UsageTokenTotals,
} from "@t3tools/contracts";

import { EMPTY_TOTALS, type UsageRecord } from "@t3tools/provider-core/server/usage";
import { lookupRate, priceUsageWithCacheSavings, type RateTable } from "./usagePricing.ts";

// en-CA gives ISO-ordered parts in the requested zone; Date getters are host-local.
export function makeDayFormatter(timeZone: string): (timestampMs: number) => string | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  }
  // Cache quarter-hour slots to avoid per-record Intl calls; fixed-offset midnight can split slots and needs exact formatting.
  // UTC midnight always aligns with whole epoch days.
  const slotMs = timeZone === "UTC" ? 24 * HOUR_MS : QUARTER_HOUR_MS;
  const days = new Map<number, string | null>();
  let wallClock: Intl.DateTimeFormat | undefined;
  const offsetAt = (timestampMs: number) => {
    wallClock ??= new Intl.DateTimeFormat("en-CA", {
      timeZone: format.resolvedOptions().timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    const parts: Record<string, number> = {};
    for (const part of wallClock.formatToParts(new Date(timestampMs))) {
      parts[part.type] = Number(part.value);
    }
    const { year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN } = parts;
    // Callers pass whole seconds, which the wall clock reproduces exactly.
    const offsetMs = Date.UTC(year, month - 1, day, hour, minute, second) - timestampMs;
    return { year, month, day, offsetMs };
  };
  // Fills every slot of the local day containing the slot when the UTC offset is the same at the
  // day's first second, the slot and its last second. Any offset change (DST, a rollback that
  // re-enters the previous date) falls back to the exact slot check for that day.
  let unverifiedDay = { start: 0, end: 0 };
  const fillLocalDay = (slot: number): string | undefined => {
    const slotStart = slot * slotMs;
    if (unverifiedDay.start <= slotStart && slotStart < unverifiedDay.end) return undefined;
    const { year, month, day, offsetMs } = offsetAt(slotStart);
    const start = Date.UTC(year, month - 1, day) - offsetMs;
    const end = Date.UTC(year, month - 1, day + 1) - offsetMs;
    if (!(start >= -MAX_DATE_MS && end <= MAX_DATE_MS && slotStart + slotMs <= end))
      return undefined;
    if (offsetAt(start).offsetMs !== offsetMs || offsetAt(end - 1000).offsetMs !== offsetMs) {
      unverifiedDay = { start, end };
      return undefined;
    }
    const label = format.format(new Date(start));
    for (let s = Math.ceil(start / slotMs); (s + 1) * slotMs <= end; s++) days.set(s, label);
    return label;
  };
  return (timestampMs) => {
    if (!Number.isFinite(timestampMs) || Math.abs(timestampMs) > MAX_DATE_MS) {
      return null;
    }
    const slot = Math.floor(timestampMs / slotMs);
    let day = days.get(slot);
    if (day === undefined && slotMs === QUARTER_HOUR_MS) {
      day = fillLocalDay(slot);
    }
    if (day === undefined) {
      const first = format.format(new Date(Math.max(-MAX_DATE_MS, slot * slotMs)));
      const last = format.format(new Date(Math.min(MAX_DATE_MS, (slot + 1) * slotMs - 1)));
      day = first === last ? first : null;
      days.set(slot, day);
    }
    return day ?? format.format(new Date(timestampMs));
  };
}

const MAX_DATE_MS = 8_640_000_000_000_000;
const QUARTER_HOUR_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

interface MutableBucket {
  totals: { -readonly [K in keyof UsageTokenTotals]: number };
  costUsd: number;
  cacheSavingsUsd: number;
  categoryCostUsd: UsageCategoryCost | null;
  fastCostUsd: number;
  ultrafastCostUsd: number;
  speedPremiumUsd: number;
  records: number;
  unpricedRecords: number;
  unpricedTokens: number;
  providerReportedRecords: number;
  sessions: Set<string>;
}

export interface AggregateOptions {
  readonly timeZone: string;
  readonly sinceDay: string;
  readonly untilDay: string;
  readonly rates: RateTable;
  readonly priceOverrides?: RateTable;
  readonly modelAliases?: ReadonlyMap<string, string>;
  readonly rateModel?: (provider: UsageRecord["provider"], model: string) => string | undefined;
  readonly modelFilter?: UsageModelFilter;
  readonly resolution?: UsageResolution;
  readonly sinceTimeMs?: number;
  readonly untilTimeMs?: number;
  readonly expectedRecords?: number;
}

export function usageTimestampFilter(
  options: Pick<
    AggregateOptions,
    "timeZone" | "sinceDay" | "untilDay" | "sinceTimeMs" | "untilTimeMs"
  >,
) {
  const toDay = makeDayFormatter(options.timeZone);
  return (timestampMs: number) => {
    if (options.sinceTimeMs !== undefined && options.untilTimeMs !== undefined) {
      return timestampMs >= options.sinceTimeMs && timestampMs < options.untilTimeMs;
    }
    const day = toDay(timestampMs);
    return day !== null && day >= options.sinceDay && day <= options.untilDay;
  };
}

export function resolveModelAliases(
  aliases: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const models = Object.keys(aliases);
  const memo = new Map<string, string | null>();
  for (const model of models) {
    if (memo.has(model)) continue;
    const path: string[] = [];
    let target = model;
    while (Object.hasOwn(aliases, target) && !memo.has(target)) {
      path.push(target);
      // Null marks both the active walk and paths that end in a cycle.
      memo.set(target, null);
      target = aliases[target]!;
    }
    const terminal = Object.hasOwn(aliases, target) ? (memo.get(target) ?? null) : target;
    for (const alias of path) memo.set(alias, terminal);
  }

  const resolved = new Map<string, string>();
  for (const model of models) {
    const target = memo.get(model);
    if (target !== null && target !== undefined) resolved.set(model, target);
  }
  return resolved;
}

/** Matches original IDs, so an alias cannot pull excluded usage into a kept model. */
function keepsUsageRecord(filter: UsageModelFilter | undefined, record: UsageRecord): boolean {
  if (filter === undefined) return true;
  const model = record.model.trim();
  const matches = (selector: UsageModelSelector) =>
    selector.model === model &&
    (selector.provider === undefined || selector.provider === record.provider);
  return (filter.include?.some(matches) ?? true) && !(filter.exclude?.some(matches) ?? false);
}

const selectorKey = (selector: UsageModelSelector) =>
  JSON.stringify([selector.provider ?? null, selector.model]);

const canonicalSelectors = (selectors: readonly UsageModelSelector[]) =>
  [...new Map(selectors.map((selector) => [selectorKey(selector), selector]))]
    // Code-unit order, so servers in different locales echo the same form.
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, selector]) => selector);

/** Equal filters get one form, so they share scans and clients can compare echoed filters. */
export function canonicalModelFilter(
  filter: UsageModelFilter | undefined,
): UsageModelFilter | undefined {
  if (filter === undefined) return undefined;
  const exclude = filter.exclude?.length ? canonicalSelectors(filter.exclude) : undefined;
  if (filter.include === undefined && exclude === undefined) return undefined;
  return {
    ...(filter.include === undefined ? {} : { include: canonicalSelectors(filter.include) }),
    ...(exclude === undefined ? {} : { exclude }),
  };
}

export interface PreAggregatedDayBucket {
  readonly day: UsageDay;
  readonly provider: UsageRecord["provider"];
  readonly model: string;
  readonly totals: UsageTokenTotals;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly categoryCostUsd: UsageCategoryCost | null;
  readonly fastCostUsd: number;
  readonly ultrafastCostUsd: number;
  readonly speedPremiumUsd: number;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly unpricedTokens: number;
  readonly providerReportedRecords: number;
  readonly sessionIds: readonly string[];
}

export interface PreAggregatedFileRollup {
  readonly buckets: readonly PreAggregatedDayBucket[];
  /** Distinct days of all raw records in the file, before modelFilter, for exact scannedFiles counts. */
  readonly rawDays: readonly string[];
}

export type PreAggregateOptions = Pick<
  AggregateOptions,
  "timeZone" | "rates" | "priceOverrides" | "modelAliases" | "rateModel" | "modelFilter"
>;

/**
 * Pre-aggregates an isolated file's records into per-(day, provider, model) buckets independent of
 * the date window, so repeated scans across windows or unchanged historical files skip per-record pricing.
 */
export function preAggregateFileRecords(
  records: readonly UsageRecord[],
  options: PreAggregateOptions,
  toDay: (timestampMs: number) => string | null = makeDayFormatter(options.timeZone),
): PreAggregatedFileRollup {
  const buckets = new Map<
    string,
    {
      readonly day: UsageDay;
      readonly provider: UsageRecord["provider"];
      readonly model: string;
      readonly bucket: MutableBucket;
    }
  >();
  const rawDays = new Set<string>();
  let previous: ReturnType<typeof buckets.get>;
  for (const input of records) {
    const day = toDay(input.timestampMs);
    if (day === null) continue;
    rawDays.add(day);
    if (!keepsUsageRecord(options.modelFilter, input)) continue;
    const aliasedModel = options.modelAliases?.get(input.model);
    let record = input;
    if (aliasedModel !== undefined) {
      const { rateModel: _rateModel, ...rest } = input;
      const rateModel =
        lookupRate(options.rates, aliasedModel) === null
          ? options.rateModel?.(input.provider, aliasedModel)
          : undefined;
      record =
        rateModel === undefined
          ? { ...rest, model: aliasedModel }
          : { ...rest, model: aliasedModel, rateModel };
    }
    let entry = previous;
    if (
      entry === undefined ||
      entry.day !== day ||
      entry.provider !== record.provider ||
      entry.model !== record.model
    ) {
      const key = `${day}\u0000${record.provider}\u0000${record.model}`;
      entry = buckets.get(key);
      if (entry === undefined) {
        entry = {
          day: day as UsageDay,
          provider: record.provider,
          model: record.model,
          bucket: {
            totals: { ...EMPTY_TOTALS },
            costUsd: 0,
            cacheSavingsUsd: 0,
            categoryCostUsd: null,
            fastCostUsd: 0,
            ultrafastCostUsd: 0,
            speedPremiumUsd: 0,
            records: 0,
            unpricedRecords: 0,
            unpricedTokens: 0,
            providerReportedRecords: 0,
            sessions: new Set<string>(),
          },
        };
        buckets.set(key, entry);
      }
      previous = entry;
    }
    accumulateRecord(entry.bucket, record, options.rates, options.priceOverrides);
    if (record.sessionId.length > 0) entry.bucket.sessions.add(record.sessionId);
  }
  const result: PreAggregatedDayBucket[] = [];
  for (const { day, provider, model, bucket } of buckets.values()) {
    result.push({
      day,
      provider,
      model,
      totals: { ...bucket.totals },
      costUsd: bucket.costUsd,
      cacheSavingsUsd: bucket.cacheSavingsUsd,
      categoryCostUsd: bucket.categoryCostUsd,
      fastCostUsd: bucket.fastCostUsd,
      ultrafastCostUsd: bucket.ultrafastCostUsd,
      speedPremiumUsd: bucket.speedPremiumUsd,
      records: bucket.records,
      unpricedRecords: bucket.unpricedRecords,
      unpricedTokens: bucket.unpricedTokens,
      providerReportedRecords: bucket.providerReportedRecords,
      sessionIds: [...bucket.sessions],
    });
  }
  return { buckets: result, rawDays: [...rawDays] };
}

export function makeUsageDayFormatter(timeZone: string): (timestampMs: number) => string | null {
  return makeDayFormatter(timeZone);
}

function accumulateRecord(
  bucket: MutableBucket,
  record: UsageRecord,
  rates: RateTable,
  priceOverrides?: RateTable,
): void {
  const priced = priceUsageWithCacheSavings(rates, record, priceOverrides);

  const totals = bucket.totals;
  totals.uncachedInputTokens += record.totals.uncachedInputTokens;
  totals.cachedInputTokens += record.totals.cachedInputTokens;
  totals.cacheCreationTokens += record.totals.cacheCreationTokens;
  totals.outputTokens += record.totals.outputTokens;
  totals.reasoningTokens += record.totals.reasoningTokens;
  bucket.costUsd += priced.costUsd;
  if (priced.categoryCostUsd !== null) {
    const sum = bucket.categoryCostUsd;
    const add = priced.categoryCostUsd;
    bucket.categoryCostUsd =
      sum === null
        ? add
        : {
            input: sum.input + add.input,
            cacheRead: sum.cacheRead + add.cacheRead,
            cacheWrite: sum.cacheWrite + add.cacheWrite,
            output: sum.output + add.output,
          };
  }
  if (record.speed === "fast") bucket.fastCostUsd += priced.costUsd;
  if (record.speed === "ultrafast") bucket.ultrafastCostUsd += priced.costUsd;
  bucket.speedPremiumUsd += priced.speedPremiumUsd;
  bucket.cacheSavingsUsd += priced.cacheSavingsUsd;
  bucket.records += 1;
  if (priced.costSource === "unpriced") {
    bucket.unpricedRecords += 1;
    bucket.unpricedTokens +=
      record.totals.uncachedInputTokens +
      record.totals.cachedInputTokens +
      record.totals.cacheCreationTokens +
      record.totals.outputTokens;
  }
  if (priced.costSource === "providerReported") bucket.providerReportedRecords += 1;
}

export interface AggregateResult {
  readonly buckets: readonly UsageBucket[];
  readonly duplicatesDropped: number;
  readonly outOfWindow: number;
}

/**
 * Partial copies share a billed message's key: keep each token channel's maximum and the larger
 * reported cost, and the first copy's time, model, session and speed so it stays in its bucket.
 */
export function mergeUsageCopies(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.max(held.reportedCostUsd, copy.reportedCostUsd);
  const heldModelCalls = held.modelCalls ?? 0;
  const copyModelCalls = copy.modelCalls ?? 0;
  const modelCalls = Math.max(heldModelCalls, copyModelCalls);
  if (
    b.uncachedInputTokens <= a.uncachedInputTokens &&
    b.cachedInputTokens <= a.cachedInputTokens &&
    b.cacheCreationTokens <= a.cacheCreationTokens &&
    b.outputTokens <= a.outputTokens &&
    b.reasoningTokens <= a.reasoningTokens &&
    (copy.cacheCreation1hTokens ?? 0) <= (held.cacheCreation1hTokens ?? 0) &&
    copyModelCalls <= heldModelCalls &&
    reportedCostUsd === held.reportedCostUsd
  ) {
    return held;
  }
  const cacheCreation1hTokens = Math.max(
    held.cacheCreation1hTokens ?? 0,
    copy.cacheCreation1hTokens ?? 0,
  );
  return {
    ...held,
    ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
    ...(modelCalls > 1 ? { modelCalls } : {}),
    totals: {
      uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.max(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

/**
 * Grok reports each turn once, complete, so real copies are equal. A larger one is a deleted
 * transcript's pre-v17 maximum over turns that shared a prompt id, whichever source it came from.
 */
function smallestGrokCopy(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.min(held.reportedCostUsd, copy.reportedCostUsd);
  const modelCalls =
    held.modelCalls !== undefined && copy.modelCalls !== undefined
      ? Math.min(held.modelCalls, copy.modelCalls)
      : (held.modelCalls ?? copy.modelCalls);
  return {
    ...held,
    ...(modelCalls !== undefined && modelCalls > 1 ? { modelCalls } : {}),
    totals: {
      uncachedInputTokens: Math.min(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.min(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.min(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.min(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.min(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

const FIRST_COPY_MIN_SLOTS = 1024;

export function keyFingerprint(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  return hash;
}

class FirstCopies {
  readonly records: UsageRecord[] = [];
  readonly buckets: Array<MutableBucket | null> = [];
  #slots: Int32Array;
  #bits: number;

  constructor(expectedKeys: number) {
    let bits = Math.log2(FIRST_COPY_MIN_SLOTS);
    while (2 ** bits < expectedKeys * 2) bits += 1;
    this.#bits = bits;
    this.#slots = new Int32Array(2 ** (bits + 1));
  }

  claim(key: string, record: UsageRecord): number {
    if ((this.records.length + 1) * 2 > 2 ** this.#bits) this.#grow();
    const fingerprint = keyFingerprint(key);
    const slots = this.#slots;
    const mask = 2 ** this.#bits - 1;
    let at = Math.imul(fingerprint, 0x9e3779b1) >>> (32 - this.#bits);
    for (;;) {
      const owner = slots[2 * at + 1]!;
      if (owner === 0) break;
      if (slots[2 * at] === fingerprint && this.records[owner - 1]!.dedupeKey === key) {
        return owner - 1;
      }
      at = (at + 1) & mask;
    }
    slots[2 * at] = fingerprint;
    slots[2 * at + 1] = this.records.length + 1;
    this.records.push(record);
    this.buckets.push(null);
    return -1;
  }

  #place(fingerprint: number, owner: number): void {
    const slots = this.#slots;
    const mask = 2 ** this.#bits - 1;
    let at = Math.imul(fingerprint, 0x9e3779b1) >>> (32 - this.#bits);
    while (slots[2 * at + 1] !== 0) at = (at + 1) & mask;
    slots[2 * at] = fingerprint;
    slots[2 * at + 1] = owner;
  }

  #grow(): void {
    const previous = this.#slots;
    this.#bits += 1;
    this.#slots = new Int32Array(2 ** (this.#bits + 1));
    for (let at = 0; at < previous.length; at += 2) {
      if (previous[at + 1] !== 0) this.#place(previous[at]!, previous[at + 1]!);
    }
  }
}

/** Deduplicates across the whole scan; Claude copies records into resumed/forked transcripts. */
export class UsageAggregator {
  readonly #buckets = new Map<string, MutableBucket>();
  readonly #firstCopies: FirstCopies;
  #settled = 0;
  readonly #toDay: (timestampMs: number) => string | null;
  readonly #hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null;
  readonly #options: AggregateOptions;
  #lastBucket: {
    readonly day: string;
    readonly hourIndex: number;
    readonly provider: string;
    readonly model: string;
    readonly source: string;
    readonly bucket: MutableBucket;
  } | null = null;
  #duplicatesDropped = 0;
  #outOfWindow = 0;

  constructor(options: AggregateOptions) {
    this.#options = options;
    this.#firstCopies = new FirstCopies(options.expectedRecords ?? 0);
    this.#toDay = makeDayFormatter(options.timeZone);
    if (options.resolution === "hour") {
      if (options.sinceTimeMs === undefined || options.untilTimeMs === undefined) {
        throw new Error("Hourly usage aggregation requires exact time bounds");
      }
      this.#hourlyWindow = {
        sinceTimeMs: options.sinceTimeMs,
        untilTimeMs: options.untilTimeMs,
      };
    } else {
      this.#hourlyWindow = null;
    }
  }

  add(input: UsageRecord, sourcePath?: string): boolean {
    if (!keepsUsageRecord(this.#options.modelFilter, input)) return false;
    const record = this.#mapModel(input);
    const key = record.dedupeKey;
    const copies = this.#firstCopies;
    const held = key === null ? -1 : copies.claim(key, record);
    if (held !== -1) {
      this.#duplicatesDropped += 1;
      if (copies.buckets[held] !== null) {
        copies.records[held] =
          record.provider === "grok"
            ? smallestGrokCopy(copies.records[held]!, record)
            : mergeUsageCopies(copies.records[held]!, record);
      }
      return false;
    }

    const bucket = this.#placeInWindow(record, sourcePath ?? "");
    if (key !== null) copies.buckets[copies.records.length - 1] = bucket;
    if (bucket === null) {
      this.#outOfWindow += 1;
      return false;
    }
    // Keyed usage is counted in settle(), once all its copies are merged.
    if (key === null) this.#accumulate(bucket, record);
    if (record.sessionId.length > 0) bucket.sessions.add(record.sessionId);
    return true;
  }

  addPreAggregated(entry: PreAggregatedDayBucket, sourcePath?: string): boolean {
    if (
      this.#hourlyWindow !== null ||
      entry.day < this.#options.sinceDay ||
      entry.day > this.#options.untilDay
    ) {
      return false;
    }
    const bucket = this.#bucketFor(entry.day, -1, entry.provider, entry.model, sourcePath ?? "");
    const totals = bucket.totals;
    totals.uncachedInputTokens += entry.totals.uncachedInputTokens;
    totals.cachedInputTokens += entry.totals.cachedInputTokens;
    totals.cacheCreationTokens += entry.totals.cacheCreationTokens;
    totals.outputTokens += entry.totals.outputTokens;
    totals.reasoningTokens += entry.totals.reasoningTokens;
    bucket.costUsd += entry.costUsd;
    if (entry.categoryCostUsd !== null) {
      const sum = bucket.categoryCostUsd;
      const add = entry.categoryCostUsd;
      bucket.categoryCostUsd =
        sum === null
          ? add
          : {
              input: sum.input + add.input,
              cacheRead: sum.cacheRead + add.cacheRead,
              cacheWrite: sum.cacheWrite + add.cacheWrite,
              output: sum.output + add.output,
            };
    }
    bucket.fastCostUsd += entry.fastCostUsd;
    bucket.ultrafastCostUsd += entry.ultrafastCostUsd;
    bucket.speedPremiumUsd += entry.speedPremiumUsd;
    bucket.cacheSavingsUsd += entry.cacheSavingsUsd;
    bucket.records += entry.records;
    bucket.unpricedRecords += entry.unpricedRecords;
    bucket.unpricedTokens += entry.unpricedTokens;
    bucket.providerReportedRecords += entry.providerReportedRecords;
    for (const sessionId of entry.sessionIds) bucket.sessions.add(sessionId);
    return true;
  }

  #placeInWindow(record: UsageRecord, source: string): MutableBucket | null {
    if (
      this.#hourlyWindow !== null &&
      (record.timestampMs < this.#hourlyWindow.sinceTimeMs ||
        record.timestampMs >= this.#hourlyWindow.untilTimeMs)
    ) {
      return null;
    }

    const day = this.#toDay(record.timestampMs);
    if (
      day === null ||
      (this.#hourlyWindow === null &&
        (day < this.#options.sinceDay || day > this.#options.untilDay))
    ) {
      return null;
    }

    const hourIndex =
      this.#hourlyWindow === null
        ? -1
        : Math.floor((record.timestampMs - this.#hourlyWindow.sinceTimeMs) / HOUR_MS);
    return this.#bucketFor(day, hourIndex, record.provider, record.model, source);
  }

  #accumulate(bucket: MutableBucket, record: UsageRecord): void {
    accumulateRecord(bucket, record, this.#options.rates, this.#options.priceOverrides);
  }

  // Aliases use the target's rate. Only an unpriced target goes through the provider's own rate naming.
  #mapModel(record: UsageRecord): UsageRecord {
    const model = this.#options.modelAliases?.get(record.model);
    if (model === undefined) return record;
    const { rateModel: _rateModel, ...rest } = record;
    const rateModel =
      lookupRate(this.#options.rates, model) === null
        ? this.#options.rateModel?.(record.provider, model)
        : undefined;
    return rateModel === undefined ? { ...rest, model } : { ...rest, model, rateModel };
  }

  // Time-ordered records usually reuse the previous bucket; avoid rebuilding its key.
  #bucketFor(
    day: string,
    hourIndex: number,
    provider: string,
    model: string,
    source: string,
  ): MutableBucket {
    const last = this.#lastBucket;
    if (
      last !== null &&
      last.day === day &&
      last.hourIndex === hourIndex &&
      last.provider === provider &&
      last.model === model &&
      last.source === source
    ) {
      return last.bucket;
    }
    const window = this.#hourlyWindow;
    const hourStart =
      window === null ? "" : new Date(window.sinceTimeMs + hourIndex * HOUR_MS).toISOString();
    const key = `${day}\u0000${hourStart}\u0000${provider}\u0000${model}\u0000${source}`;
    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        totals: { ...EMPTY_TOTALS },
        costUsd: 0,
        cacheSavingsUsd: 0,
        categoryCostUsd: null,
        fastCostUsd: 0,
        ultrafastCostUsd: 0,
        speedPremiumUsd: 0,
        records: 0,
        unpricedRecords: 0,
        unpricedTokens: 0,
        providerReportedRecords: 0,
        sessions: new Set<string>(),
      };
      this.#buckets.set(key, bucket);
    }
    this.#lastBucket = { day, hourIndex, provider, model, source, bucket };
    return bucket;
  }

  /**
   * Counts keyed usage in first-seen order, at most `limit` copies per call, so a scan can yield
   * between calls. Returns true once every copy is counted.
   */
  settle(limit: number): boolean {
    const { records, buckets } = this.#firstCopies;
    const end = Math.min(records.length, this.#settled + limit);
    for (; this.#settled < end; this.#settled += 1) {
      const bucket = buckets[this.#settled]!;
      if (bucket !== null) this.#accumulate(bucket, records[this.#settled]!);
    }
    return end === records.length;
  }

  finish(): AggregateResult {
    this.settle(Infinity);
    const buckets: UsageBucket[] = [];
    for (const [key, bucket] of this.#buckets) {
      const [day = "", hourStart = "", provider = ""] = key.split("\u0000", 3);
      const modelStart = day.length + hourStart.length + provider.length + 3;
      const sourceSeparator = key.lastIndexOf("\u0000");
      const model = key.slice(modelStart, sourceSeparator);
      const sourcePath = key.slice(sourceSeparator + 1);
      const category = bucket.categoryCostUsd;
      const fastCostUsd = roundUsd(bucket.fastCostUsd);
      const ultrafastCostUsd = roundUsd(bucket.ultrafastCostUsd);
      const speedPremiumUsd = roundUsd(bucket.speedPremiumUsd);
      buckets.push({
        day: day as UsageDay,
        ...(hourStart === "" ? {} : { hourStart }),
        provider: provider as UsageBucket["provider"],
        model,
        ...(sourcePath === "" ? {} : { sourcePath }),
        totals: { ...bucket.totals },
        costUsd: bucket.costUsd,
        cacheSavingsUsd: bucket.cacheSavingsUsd,
        ...(category === null
          ? {}
          : {
              categoryCostUsd: {
                input: roundUsd(category.input),
                cacheRead: roundUsd(category.cacheRead),
                cacheWrite: roundUsd(category.cacheWrite),
                output: roundUsd(category.output),
              },
            }),
        ...(fastCostUsd === 0 ? {} : { fastCostUsd }),
        ...(ultrafastCostUsd === 0 ? {} : { ultrafastCostUsd }),
        ...(speedPremiumUsd === 0 ? {} : { speedPremiumUsd }),
        costSource: resolveCostSource(bucket),
        records: bucket.records,
        unpricedRecords: bucket.unpricedRecords,
        unpricedTokens: bucket.unpricedTokens,
        sessions: bucket.sessions.size,
      });
    }
    buckets.sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        (a.hourStart ?? "").localeCompare(b.hourStart ?? "") ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    );

    return {
      buckets,
      duplicatesDropped: this.#duplicatesDropped,
      outOfWindow: this.#outOfWindow,
    };
  }
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function resolveCostSource(bucket: MutableBucket): UsageBucket["costSource"] {
  if (bucket.unpricedRecords === bucket.records) return "unpriced";
  if (bucket.providerReportedRecords === bucket.records) return "providerReported";
  return "modelPriced";
}
