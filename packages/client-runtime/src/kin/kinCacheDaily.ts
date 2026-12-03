import type { KinCacheDailyResult } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { M as MFunctionType } from "gt-i18n";

/** The Usage page's cache line for Kin: one set of words on web and phone. */
export const KIN_CACHE_DAILY_COPY = {
  reading: "reading…",
  failed: "Couldn't read Avalon Flow's cache figures.",
  retry: "Retry",
  byKind: "By kind of work",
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
  size: "conversation too long",
  model: "model changed",
  instructions: "instructions changed",
  tool_list: "tools changed",
  lead: "agent changed",
  members: (m) => m(msg("chat access changed")),
  other_chat: (m) => m(msg("cross-chat or unverified context")),
  paused: "paused or stopped",
  standing: "standing notes changed",
  missed: "last turn missed the cache",
  changes: "changes couldn't be listed",
  summary: "started over from a summary",
  cold_large: "cheaper to start over after a pause",
  unseen: "earlier turn couldn't be checked",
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
const sharePart = (share: number | null) =>
  share === null
    ? "cache share not available"
    : // Floored: 97.99% must not read as the 98% the owner asks for.
      `${Math.floor(share * 100)}% of input read from cache`;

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
  day === "today" ? "Avalon Flow today" : "Avalon Flow yesterday";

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
      sharePart(figure.readShare),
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

/**
 * What woke a turn, by the kind `host/cacheDaily.ts` stores: the event's tag, with check-ins and
 * GitHub split by what they carried. A kind missing here reads as "Other work", never as its tag.
 */
const WAKE_LABELS: Readonly<Record<string, (resolve: MFunctionType) => string>> = {
  "chat.message": (m) => m(msg("Chat messages")),
  "chat.reaction": (m) => m(msg("Reactions")),
  "widget.action": (m) => m(msg("Card taps")),
  "deferral.due": (m) => m(msg("Reminders and follow-ups")),
  "record.changed": (m) => m(msg("Task changes")),
  "task.finished": (m) => m(msg("Finished helper tasks")),
  "action.resolved": (m) => m(msg("Approvals settled")),
  "bills.read": (m) => m(msg("Bills")),
  routine: (m) => m(msg("Briefs and routines")),
  watchdog: (m) => m(msg("Memory checks")),
  resume: (m) => m(msg("Catching up after a pause")),
  "pulse.check_in": (m) => m(msg("Check-ins")),
  "pulse.outside": (m) => m(msg("Mail arrivals")),
  "pulse.mail_rule": (m) => m(msg("Mail rules")),
  "pulse.other": (m) => m(msg("Other updates")),
  "github.review": (m) => m(msg("GitHub reviews")),
  "github.review_request": (m) => m(msg("GitHub review requests")),
  "github.call": (m) => m(msg("GitHub mentions")),
  "github.label": (m) => m(msg("GitHub labels")),
  "github.checks": (m) => m(msg("GitHub failing checks")),
  "github.triage": (m) => m(msg("GitHub triage")),
  "github.triage_reply": (m) => m(msg("GitHub triage replies")),
  github: (m) => m(msg("Other GitHub events")),
};
const ROAD_LABELS: Readonly<Record<"helpers" | "dream", (resolve: MFunctionType) => string>> = {
  helpers: (m) => m(msg("Coding helpers")),
  dream: (m) => m(msg("Nightly memory pass")),
};
const otherWork = (m: MFunctionType) => m(msg("Other work"));

type Tokens = KinCacheDailyResult["tokens"];
type Group = {
  label: string;
  count: number;
  postedNothing: number | null;
  tokens: Tokens;
  costUsd: number | null;
};
const readShare = ({ input, cacheRead, cacheWrite }: Tokens) => {
  const all = input + cacheRead + cacheWrite;
  return all === 0 ? null : cacheRead / all;
};
const spent = ({ costUsd, tokens }: Pick<Group, "costUsd" | "tokens">) =>
  costUsd === null
    ? tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output > 0
    : costUsd > 0;
const byCost = (a: Group, b: Group) =>
  // An unpriced kind can't be ranked against priced ones, so it follows them.
  (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.count - a.count || a.label.localeCompare(b.label);

function grouped(
  rows: readonly (Omit<Group, "label"> & { label: (resolve: MFunctionType) => string })[],
  resolve: MFunctionType,
) {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    // A kind with nothing done is left out; one billed for runs that never completed is not.
    if (row.count === 0 && !spent(row)) continue;
    const label = row.label(resolve);
    const prior = groups.get(label);
    groups.set(
      label,
      prior === undefined
        ? { ...row, label }
        : {
            label,
            count: prior.count + row.count,
            postedNothing:
              prior.postedNothing === null || row.postedNothing === null
                ? null
                : prior.postedNothing + row.postedNothing,
            tokens: {
              input: prior.tokens.input + row.tokens.input,
              cacheRead: prior.tokens.cacheRead + row.tokens.cacheRead,
              cacheWrite: prior.tokens.cacheWrite + row.tokens.cacheWrite,
              output: prior.tokens.output + row.tokens.output,
            },
            costUsd:
              prior.costUsd === null || row.costUsd === null ? null : prior.costUsd + row.costUsd,
          },
    );
  }
  return [...groups.values()].sort(byCost);
}

/**
 * One day's cost by kind of work, most expensive first, then the coding helpers and the nightly
 * memory pass. Empty for a server that doesn't send the split, so the page reads as before.
 */
export function kinCacheDayBreakdown(
  figure: KinCacheDailyResult,
  resolve: MFunctionType = mFallback,
) {
  const wakes = grouped(
    (figure.byWake ?? []).map((wake) => ({
      label: Object.hasOwn(WAKE_LABELS, wake.kind) ? WAKE_LABELS[wake.kind]! : otherWork,
      count: wake.turns,
      postedNothing: wake.postedNothing,
      tokens: wake.tokens,
      costUsd: wake.costUsd,
    })),
    resolve,
  );
  const roads = grouped(
    (figure.otherRoads ?? []).map((road) => ({
      label: ROAD_LABELS[road.kind],
      count: road.threads,
      postedNothing: null,
      tokens: road.tokens,
      costUsd: road.costUsd,
    })),
    resolve,
  );
  return [
    ...wakes.map((group) => ({ group, unit: "turn" })),
    ...roads.map((group) => ({ group, unit: "run" })),
  ].map(({ group, unit }) => {
    const parts = [
      count(group.count, unit),
      group.costUsd === null ? "cost not available" : about(group.costUsd),
      sharePart(readShare(group.tokens)),
    ];
    if (group.postedNothing !== null && group.postedNothing > 0)
      parts.push(`${group.postedNothing.toLocaleString("en-US")} posted nothing`);
    const body = parts.join(KIN_CACHE_PART_JOIN);
    return { label: group.label, body, text: `${group.label}: ${body}` };
  });
}

/** The calendar day before `day` (YYYY-MM-DD), whatever the device's own zone. */
export const previousKinDay = (day: string) =>
  DateTime.formatIsoDate(DateTime.subtract(DateTime.makeUnsafe(`${day}T00:00:00Z`), { days: 1 }));
