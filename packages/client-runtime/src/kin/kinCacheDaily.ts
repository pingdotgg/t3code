import type { KinCacheDailyResult } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

/** The Usage page's cache line for Kin: one set of words on web and phone. */
export const KIN_CACHE_DAILY_COPY = {
  reading: "reading…",
  failed: "Couldn't read Kin's cache figures.",
  retry: "Retry",
} as const;

/**
 * Why a turn started a fresh session, by the code the host stores (`lead/sessionCarry.ts` and the
 * carry step in `WakeupRunner.ts`). A code missing here is counted as "other", never hidden.
 */
type ReasonLabel = string | ((resolve: MFunctionType) => string);
const FRESH_REASON_LABELS: Readonly<Record<string, ReasonLabel>> = {
  off: "carry turned off",
  provider: "other AI program",
  thread: (m) => m(msg("chat not eligible to continue")),
  chat: "new chat",
  marked: "read outside content",
  ended: (m) => m(msg("no session to continue")),
  foreign_run: "another run in between",
  expired: "cache expired",
  size: "conversation too long",
  boot: "Kin restarted",
  model: "model changed",
  instructions: "instructions changed",
  tool_list: "tools changed",
  lead: "agent changed",
  members: (m) => m(msg("chat access changed")),
  other_chat: (m) => m(msg("cross-chat or unverified context")),
  lists: "lists changed",
  budgets: "budgets changed",
  recipes: "recipes changed",
  zone: "time zone changed",
  paused: "paused or stopped",
  standing: "standing notes changed",
  index: "records index changed",
  missed: "last turn missed the cache",
  snapshot: "nothing saved to carry",
  changes: "changes couldn't be listed",
  summary: "started over from a summary",
  cold_large: "cheaper to start over after a pause",
  unseen: "earlier turn couldn't be checked",
  rules_overflow: "too many rule changes to add",
  no_file: "saved conversation missing",
};
/** Between parts: the dot stays with the part before it when a line wraps. */
const KIN_CACHE_PART_JOIN = "\u00a0· ";
const OTHER = "other";
const NOT_RECORDED = "not recorded";
const SHOWN_REASONS = 3;

const usd = (amount: number) =>
  amount === 0
    ? "$0"
    : amount < 0.001
      ? "under $0.001"
      : `$${amount < 0.1 ? Number(amount.toPrecision(2)) : amount.toFixed(2)}`;
const count = (n: number, one: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : `${one}s`}`;
const about = (amount: number) =>
  amount > 0 && amount < 0.001 ? usd(amount) : `about ${usd(amount)}`;

function freshPart(figure: KinCacheDailyResult, resolve: MFunctionType) {
  if (figure.fresh === 0) return "no fresh starts";
  const counts = new Map<string, number>();
  let recorded = 0;
  for (const [code, n] of Object.entries(figure.freshByReason)) {
    const reason = Object.hasOwn(FRESH_REASON_LABELS, code) ? FRESH_REASON_LABELS[code] : undefined;
    const label = typeof reason === "function" ? reason(resolve) : (reason ?? OTHER);
    counts.set(label, (counts.get(label) ?? 0) + n);
    recorded += n;
  }
  if (figure.fresh > recorded) counts.set(NOT_RECORDED, figure.fresh - recorded);
  const rank = (label: string) => (label === OTHER ? 1 : label === NOT_RECORDED ? 2 : 0);
  const groups = [...counts]
    .filter(([, n]) => n > 0)
    .sort(([a, x], [b, y]) => y - x || rank(a) - rank(b) || a.localeCompare(b));
  const rest = groups.slice(SHOWN_REASONS).reduce((sum, [, n]) => sum + n, 0);
  const reasons = groups.slice(0, SHOWN_REASONS).map(([label, n]) => `${n} ${label}`);
  if (rest > 0) reasons.push(`and ${rest} more`);
  const starts = count(figure.fresh, "fresh start");
  return reasons.length === 0 ? starts : `${starts} (${reasons.join(", ")})`;
}

type KinCacheDay = "today" | "yesterday";

export const kinCacheLabel = (day: KinCacheDay) =>
  day === "today" ? "Kin today" : "Kin yesterday";

/**
 * One day's line: whole parts, so a narrow screen wraps between them and never cuts a number.
 * Null is "not available", never 0% or $0; dollars are estimates at Usage's prices.
 */
export function kinCacheDayLine(
  day: KinCacheDay,
  figure: KinCacheDailyResult,
  resolve: MFunctionType = mFallback,
) {
  const label = kinCacheLabel(day);
  const parts: string[] = [];
  if (figure.turns === 0) parts.push(day === "today" ? "no turns yet" : "no turns");
  else {
    parts.push(
      figure.readShare === null
        ? "cache share not available"
        : // Floored: 97.99% must not read as the 98% the owner asks for.
          `${Math.floor(figure.readShare * 100)}% of input read from cache`,
      figure.costPerTurnUsd === null
        ? "cost per turn not available"
        : `${about(figure.costPerTurnUsd)} a turn`,
      count(figure.turns, "turn"),
      freshPart(figure, resolve),
    );
  }
  if (figure.upkeep.count > 0)
    parts.push(
      figure.upkeep.costUsd === null
        ? "keeping the cache warm: cost not available"
        : `keeping the cache warm ${about(figure.upkeep.costUsd)}`,
    );
  const body = parts.join(KIN_CACHE_PART_JOIN);
  return { label, body, text: `${label}: ${body}` };
}

/** The calendar day before `day` (YYYY-MM-DD), whatever the device's own zone. */
export const previousKinDay = (day: string) =>
  DateTime.formatIsoDate(DateTime.subtract(DateTime.makeUnsafe(`${day}T00:00:00Z`), { days: 1 }));
