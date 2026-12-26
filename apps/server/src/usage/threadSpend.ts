import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ThreadSpend,
  UsageProviderKind,
  UsageQuotaSnapshotPoint,
} from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type { UsageAttributedRecord } from "./UsageService.ts";

export interface SpendSession {
  readonly instanceId: ProviderInstanceId;
  readonly nativeId: string | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
}

export interface SpendMeter {
  readonly provider: UsageProviderKind;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly window: "weekly" | "monthly";
  readonly monthlyUsd: number | null;
  readonly snapshots: ReadonlyArray<
    Pick<UsageQuotaSnapshotPoint, "observedAt" | "usedPercent" | "cycleId">
  >;
  readonly partial: boolean;
}

export function estimateThreadSpend(
  nowMs: number,
  timeZone: string,
  sessions: readonly SpendSession[],
  meters: readonly SpendMeter[],
  records: readonly UsageAttributedRecord[],
): ThreadSpend {
  const zone = Option.getOrElse(DateTime.zoneMakeNamed(timeZone), () => DateTime.zoneMakeOffset(0));
  const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), zone);
  const period = (days?: number) => ({
    start:
      days === undefined
        ? 0
        : DateTime.toEpochMillis(DateTime.startOf(DateTime.subtract(now, { days }), "day")),
    partial: false,
    shares: [] as Array<ThreadSpend["total"]["shares"][number]>,
    points: 0,
  });
  const total = period();
  const today = period(0);
  const threeDays = period(2);
  const sevenDays = period(6);
  const periods = [total, today, threeDays, sevenDays];
  const missing = (end: number) => {
    for (const p of periods) if (end >= p.start) p.partial = true;
  };
  const bySession = new Map<string, SpendSession[]>();
  for (const session of sessions) {
    if (!session.nativeId || !meters.some((m) => m.instanceIds.includes(session.instanceId))) {
      missing(session.completedAt ? Date.parse(session.completedAt) : nowMs);
      continue;
    }
    const spans = bySession.get(session.nativeId) ?? [];
    spans.push(session);
    bySession.set(session.nativeId, spans);
  }

  for (const meter of meters) {
    const owned = records
      .filter(
        (r) =>
          r.provider === meter.provider &&
          r.timestampMs <= nowMs &&
          r.instanceIds.some((id) => meter.instanceIds.includes(id)),
      )
      .sort((a, b) => a.timestampMs - b.timestampMs);
    const seen = new Set<SpendSession>();
    const inThread = (record: UsageAttributedRecord) => {
      const spans = record.sessionId ? bySession.get(record.sessionId) : undefined;
      let matches = false;
      for (const span of spans ?? []) {
        if (
          !record.instanceIds.includes(span.instanceId) ||
          record.timestampMs < Date.parse(span.startedAt) ||
          (span.completedAt && record.timestampMs > Date.parse(span.completedAt))
        )
          continue;
        seen.add(span);
        matches = true;
      }
      return matches;
    };
    for (const p of periods) p.points = 0;
    let cursor = 0;
    let baseline: SpendMeter["snapshots"][number] | undefined;
    // Flat samples are not new baselines: several turns can contribute to one rounded point.
    for (const sample of meter.snapshots) {
      const end = Date.parse(sample.observedAt);
      if (end > nowMs || !Number.isFinite(end)) continue;
      if (
        baseline &&
        sample.cycleId === baseline.cycleId &&
        sample.usedPercent === baseline.usedPercent
      )
        continue;
      const delta =
        baseline && sample.cycleId === baseline.cycleId && end > Date.parse(baseline.observedAt)
          ? sample.usedPercent - baseline.usedPercent
          : 0;
      baseline = sample;
      const first = cursor;
      let tokens = 0;
      let cost = 0;
      let priced = true;
      while (cursor < owned.length && owned[cursor]!.timestampMs <= end) {
        const r = owned[cursor++]!;
        tokens += r.tokens;
        if (r.costUnknown || !r.costUsd || r.costUsd < 0) priced = false;
        else cost += r.costUsd;
      }
      // Prices only weight relative usage. Never mix token and cost weights within a reading.
      const weight = priced ? cost : tokens;
      for (let i = first; i < cursor; i++) {
        const r = owned[i]!;
        if (!inThread(r)) continue;
        if (delta <= 0 || weight <= 0 || r.tokensUnknown) {
          missing(r.timestampMs);
          continue;
        }
        const points = (delta * (priced ? r.costUsd! : r.tokens)) / weight;
        for (const p of periods) if (r.timestampMs >= p.start) p.points += points;
      }
    }
    for (let i = cursor; i < owned.length; i++) {
      const r = owned[i]!;
      if (inThread(r)) missing(r.timestampMs);
    }
    for (const session of sessions) {
      if (meter.instanceIds.includes(session.instanceId) && (!seen.has(session) || meter.partial))
        missing(session.completedAt ? Date.parse(session.completedAt) : nowMs);
    }
    for (const p of periods) {
      if (p.points > 0)
        p.shares.push({
          provider: meter.provider,
          window: meter.window,
          monthlyUsd: meter.monthlyUsd,
          percent: p.points,
        });
    }
  }
  const result = ({ partial, shares }: typeof total) => ({ partial, shares });
  return {
    total: result(total),
    today: result(today),
    threeDays: result(threeDays),
    sevenDays: result(sevenDays),
  };
}
