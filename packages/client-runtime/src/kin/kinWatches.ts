import {
  formatKinWhen,
  kinWhenParts,
  KIN_WATCH_AGAIN_DAYS,
  type EnvironmentId,
  type KinFollowUp,
  type KinWatchActor,
  type KinWatchDid,
  type KinWatchesFollowUpsInput,
  type KinWatchesListInput,
  type KinWatchesLogInput,
  type KinWatchesLogResult,
  type KinWatchLine,
  type KinWatchLogRow,
  type KinWatchWhy,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createKinQueryAtomFamily, createKinRpcCommand } from "./kinAccess.ts";
import type { kinGuardedRead } from "./kinClient.ts";
import { KIN_DAY_MS } from "./kinDays.ts";
import { kinAskedByLine } from "./kinDeferralPresentation.ts";
import { createKinRefreshTriggers } from "./kinRefresh.ts";

/** Where a watch's times are read: the reader's zone and locale; the device's own when left out. */
export interface KinWatchWords {
  readonly zone?: string | undefined;
  readonly locale?: string | undefined;
}

const zoneOf = (words: KinWatchWords) =>
  words.zone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
const ms = (iso: string) => Date.parse(iso);

/** "14:10" today, "Mon 14:10" on any other day, in the reader's zone. */
function kinWatchTime(at: number, now: number, words: KinWatchWords = {}): string {
  const zone = zoneOf(words);
  const time = formatKinWhen(at, "time", { zone, locale: words.locale });
  if (kinWhenParts(at, zone).isoDay === kinWhenParts(now, zone).isoDay) return time;
  return `${formatKinWhen(at, "weekdayShort", { zone, locale: words.locale })} ${time}`;
}

/** What Kin is doing, after "Kin is", by kind: "watching for the payment". */
export function kinWatchAbout(watch: Pick<KinWatchLine, "kind" | "about">): string {
  switch (watch.kind) {
    case "invoice_paid":
      return "watching for the payment";
    case "reply_owed":
      return `watching for ${watch.about}'s reply`;
    case "task_out":
      return "watching this work";
    case "pr":
      return "watching for the merge";
    case "turn_failed":
      return "watching for the work to run again";
    case "prepare":
      return `getting ready for ${watch.about}`;
    case "asked":
      return `watching: ${watch.about.slice(0, 120)}`;
    default:
      return "watching this";
  }
}

const stoppedBy = (by: KinWatchActor | null) =>
  by === null || by.you ? "You" : (by.name ?? (by.kind === "code" ? "Avalon Flow" : "Someone"));

/** The buttons a watch line offers, in order. */
export type KinWatchAction = "look" | "stop" | "again";

export interface KinWatchLineView {
  readonly text: string;
  readonly actions: ReadonlyArray<KinWatchAction>;
}

/**
 * The one grey line on a record Kin watches, as the design words it, or null once a closed or
 * stopped watch is past its days for Watch again.
 */
export function kinWatchLine(
  watch: KinWatchLine,
  now: number,
  words: KinWatchWords = {},
): KinWatchLineView | null {
  const time = (iso: string) => kinWatchTime(ms(iso), now, words);
  if (watch.state !== "open") {
    if (watch.closedAt === null || now - ms(watch.closedAt) > KIN_WATCH_AGAIN_DAYS * KIN_DAY_MS)
      return null;
    const text =
      watch.state === "closed"
        ? `Avalon Flow stopped watching: ${watch.closedHow ?? "it no longer applies"}`
        : `${stoppedBy(watch.closedBy)} stopped Avalon Flow watching this`;
    return { text, actions: ["again"] };
  }
  if (watch.looking) return { text: "Avalon Flow is looking now", actions: ["stop"] };
  if (watch.aside !== null)
    return {
      text:
        watch.aside.until === null
          ? "Avalon Flow will look again after the hold is lifted"
          : `Avalon Flow will look again after the hold ends on ${formatKinWhen(ms(watch.aside.until), "date", { zone: zoneOf(words), locale: words.locale })}`,
      actions: ["stop"],
    };
  const about = `Avalon Flow is ${kinWatchAbout(watch)}`;
  const next = watch.nextLookAt === null ? "" : ` · next look about ${time(watch.nextLookAt)}`;
  const actions: ReadonlyArray<KinWatchAction> = ["look", "stop"];
  switch (watch.lastOutcome) {
    case "skipped_limit":
      return { text: `${about} · next look after today's daily limit resets`, actions };
    case "cant_tell":
      return {
        text: `${about} · can't check yet: ${watch.lastLine ?? "nothing to read"}`,
        actions,
      };
    case "changed":
    case "problem":
      return {
        text:
          watch.lookedAt === null
            ? `${about}${next}`
            : `${about} · ${time(watch.lookedAt)}: ${watch.lastLine ?? "something changed"}${next}`,
        actions,
      };
    default:
      return {
        text:
          watch.lookedAt === null
            ? `${about}${next}`
            : `${about} · looked ${time(watch.lookedAt)}, nothing new${next}`,
        actions,
      };
  }
}

export const KIN_WATCH_LOG_TITLE = "What Avalon Flow checked";
export const KIN_WATCH_LOG_INTRO =
  "Avalon Flow checks unfinished work every 45 minutes, day and night.";

/** The line's buttons, the log's paging, and what a failed tap or read says. */
export const KIN_WATCH_COPY = {
  look: "Look now",
  stop: "Stop watching",
  again: "Watch again",
  failed: {
    look: "Couldn't ask Avalon Flow to look.",
    stop: "Couldn't stop watching.",
    again: "Couldn't start watching again.",
  },
  earlier: "Earlier",
  /** Under the last earlier day the host has. */
  noEarlier: "Nothing earlier.",
  unreadable: "Couldn't load what Avalon Flow checked.",
  /** Over a list kept from an earlier answer, while Kin's computer doesn't answer. */
  noAnswer: (time: string) => `Avalon Flow's computer didn't answer. This list is from ${time}.`,
} as const;

/** Whether a log row was a look that waited on the Daily limit, and from when. */
export function kinWatchLimitFrom(rows: ReadonlyArray<KinWatchLogRow>): number | null {
  let from: number | null = null;
  for (const row of rows)
    if (row._tag === "look" && row.look.outcome === "skipped_limit") {
      const at = ms(row.look.at);
      if (from === null || at < from) from = at;
    }
  return from;
}

// A routine check is the default, so only the other two reasons are said.
const KIN_WATCH_WHY_LABELS: Readonly<Record<KinWatchWhy, string | null>> = {
  asked: "You asked",
  again: "Second look",
  routine: null,
};

const KIN_WATCH_DID_LABELS: Readonly<Record<KinWatchDid, string>> = {
  problem: "Found a problem",
  closed: "Done",
  checked_work: "Checked the work",
  prepared: "Got ready for a decision",
  nothing_new: "Nothing new",
};

/** A day of the log as its heading reads: "Today", "Yesterday", "Fri 20 Nov". `day` is `2026-11-20`. */
export function kinWatchLogDay(day: string, now: number, words: KinWatchWords = {}): string {
  const zone = zoneOf(words);
  const today = kinWhenParts(now, zone).isoDay;
  if (day === today) return "Today";
  if (day === kinWhenParts(now - KIN_DAY_MS, zone).isoDay) return "Yesterday";
  // Noon UTC on that day falls on it in every zone within 12 hours of UTC; the label is the day's own.
  return formatKinWhen(Date.parse(`${day}T12:00:00Z`), "day", {
    zone: "UTC",
    locale: words.locale,
  });
}

/**
 * An earlier day folded to one counted row: "2 things Kin did · 30 checks, nothing new". `quiet`
 * when Kin did nothing that day, so the row reads grey.
 */
export function kinWatchLogDaySummary(rows: ReadonlyArray<KinWatchLogRow>): {
  readonly line: string;
  readonly quiet: boolean;
} {
  let did = 0;
  let nothing = 0;
  for (const row of rows)
    if (row._tag === "folded") nothing += row.folded.count;
    else if (row.look.did === "nothing_new") nothing += 1;
    else did += 1;
  const parts = [
    did === 0 ? null : did === 1 ? "1 thing Avalon Flow did" : `${did} things Avalon Flow did`,
    nothing === 0
      ? null
      : nothing === 1
        ? "1 check, nothing new"
        : `${nothing} checks, nothing new`,
  ].filter((part) => part !== null);
  return { line: parts.length === 0 ? "Nothing checked" : parts.join(" · "), quiet: did === 0 };
}

const keptLogs = new Map<string, { readonly log: KinWatchesLogResult; readonly at: number }>();

/**
 * A day's log as this device last had it: the host's answer, else the last one kept, so a computer
 * that stops answering leaves the list up. `since` is when a kept list is from, once a read
 * failed; null while the list is live or a read is still going.
 */
export function kinWatchLogHeld(
  key: string,
  result: AsyncResult.AsyncResult<KinWatchesLogResult, unknown>,
): { readonly log: KinWatchesLogResult; readonly since: number | null } | null {
  if (AsyncResult.isSuccess(result)) {
    if (keptLogs.get(key)?.log !== result.value)
      keptLogs.set(key, { log: result.value, at: result.timestamp });
    return { log: result.value, since: null };
  }
  const earlier = AsyncResult.isFailure(result) ? Option.getOrNull(result.previousSuccess) : null;
  const kept =
    earlier === null ? (keptLogs.get(key) ?? null) : { log: earlier.value, at: earlier.timestamp };
  if (kept === null) return null;
  return { log: kept.log, since: AsyncResult.isFailure(result) ? kept.at : null };
}

/** One row of the log as it reads: what was checked, then when, what Kin did and what it found. */
export interface KinWatchLogLine {
  readonly row: KinWatchLogRow;
  readonly title: string;
  readonly detail: string;
}

/**
 * One day of the log, newest first. A look reads "what it was about", then "time · what it did:
 * what it found"; a fold of nothing-new looks reads "9 more checks, nothing new" ("9 checks" on a
 * day with nothing else). A look that says exactly what the one above it said is dropped.
 */
export function kinWatchLogLines(
  rows: ReadonlyArray<KinWatchLogRow>,
  words: KinWatchWords = {},
): ReadonlyArray<KinWatchLogLine> {
  const zone = zoneOf(words);
  const time = (iso: string) => formatKinWhen(ms(iso), "time", { zone, locale: words.locale });
  const more = rows.some((row) => row._tag === "look") ? " more" : "";
  const lines: Array<KinWatchLogLine> = [];
  for (const row of rows) {
    if (row._tag === "folded") {
      lines.push({
        row,
        title: `${row.folded.count}${more} checks, nothing new`,
        detail: time(row.folded.at),
      });
      continue;
    }
    const { look } = row;
    const why = KIN_WATCH_WHY_LABELS[look.why];
    const found = look.did === "nothing_new" ? "" : `: ${look.line}`;
    const line: KinWatchLogLine = {
      row,
      title: look.about,
      detail: [time(look.at), `${KIN_WATCH_DID_LABELS[look.did]}${found}`, why]
        .filter((part) => part !== null)
        .join(" · "),
    };
    const above = lines.at(-1);
    if (above?.title === line.title && above.detail === line.detail) continue;
    lines.push(line);
  }
  return lines;
}

/** The log's line where the Daily limit stopped the checks that need a model. */
export function kinWatchLimitLine(at: number, words: KinWatchWords = {}): string {
  const time = formatKinWhen(at, "time", { zone: zoneOf(words), locale: words.locale });
  return `From ${time} Avalon Flow only did the checks that need no model: today's daily limit was reached.`;
}

/** Today's line before any look; "nothing" only when no watch and no follow-up is shown either. */
export function kinWatchEmptyLine(
  log: Pick<KinWatchesLogResult, "rows" | "watching" | "earlier" | "nextLookAt">,
  viewer: { readonly ownerLevel: boolean; readonly followUps: number },
  words: KinWatchWords = {},
): string {
  const none =
    log.rows.length === 0 && log.watching === 0 && log.earlier === null && viewer.followUps === 0;
  if (!none) return kinWatchNothingToday(log.nextLookAt, words);
  return viewer.ownerLevel
    ? "Avalon Flow isn't checking anything yet. Follow-ups an agent promises show here too."
    : "Avalon Flow isn't checking anything of yours yet. Follow-ups an agent promises show here too.";
}

export const KIN_FOLLOW_UP_COPY = {
  title: "Follow-ups",
  stop: "Stop",
  stopFor: (title: string) => `Stop: ${title}`,
  failed: "Couldn't stop this follow-up.",
  unreadable: "Couldn't load the follow-ups.",
  hidden: "A follow-up you can't see the details of",
} as const;

const KIN_FOLLOW_UP_ON_DUE: Readonly<Record<KinFollowUp["onDue"], string>> = {
  remind: "will send a reminder",
  // A due start posts a card asking to start, move or cancel it; nothing starts on its own.
  start: "will ask whether to start it",
  ask: "will ask about it",
  chase: "will chase it",
};

export interface KinFollowUpView {
  readonly itemId: string;
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
  /** Whether this reader may stop it: whoever asked for it, the owner or a co-owner. */
  readonly stop: boolean;
}

/** A follow-up an agent promised, as its row on What Kin checked reads, in the company's zone. */
export function kinFollowUpView(
  followUp: KinFollowUp,
  reader: { readonly ownerLevel: boolean; readonly personId: string | null },
  words: KinWatchWords = {},
): KinFollowUpView {
  const mine = reader.personId !== null && followUp.askedBy?.personId === reader.personId;
  const at = { zone: zoneOf(words), locale: words.locale };
  const due = ms(followUp.dueAt);
  const when =
    followUp.held === undefined
      ? `Due ${formatKinWhen(due, "day", at)}, ${formatKinWhen(due, "time", at)}.`
      : `Waiting for ${followUp.held.sectionName} to be switched back on.`;
  const asked = mine ? "Asked by you." : kinAskedByLine(followUp.askedBy);
  return {
    itemId: followUp.itemId,
    title: followUp.title.trim() === "" ? KIN_FOLLOW_UP_COPY.hidden : followUp.title,
    lines: [
      `${when} ${followUp.agent?.name ?? "Avalon Flow"} ${KIN_FOLLOW_UP_ON_DUE[followUp.onDue]}.`,
      ...(asked === null ? [] : [asked]),
    ],
    stop: reader.ownerLevel || mine,
  };
}

/** How many due follow-ups each switched-off section holds back, by the switch that frees them. */
export function kinHeldFollowUps(
  followUps: ReadonlyArray<KinFollowUp>,
): Partial<Record<NonNullable<KinFollowUp["held"]>["section"], number>> {
  const counts: Partial<Record<NonNullable<KinFollowUp["held"]>["section"], number>> = {};
  for (const { held } of followUps)
    if (held !== undefined) counts[held.section] = (counts[held.section] ?? 0) + 1;
  return counts;
}

/** The Sections page's line under an off section holding follow-ups; null when it holds none. */
export function kinHeldFollowUpsLine(count: number | undefined): string | null {
  if (count === undefined || count < 1) return null;
  return count === 1
    ? "1 follow-up is waiting for this to be switched back on."
    : `${count} follow-ups are waiting for this to be switched back on.`;
}

function kinWatchNothingToday(nextLookAt: string | null, words: KinWatchWords = {}): string {
  if (nextLookAt === null) return "No checks yet today.";
  const time = formatKinWhen(ms(nextLookAt), "time", { zone: zoneOf(words), locale: words.locale });
  return `No checks yet today. The next round is about ${time}.`;
}

/** The watch list, the log and the three buttons, on one app's runtime. */
export function makeKinWatches<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  guardedRead: typeof kinGuardedRead,
) {
  const refreshOn = createKinRefreshTriggers(runtime);
  const readList = guardedRead(
    createKinRpcCommand(runtime, { label: "kin:watches:read", tag: "kin.watches.list" }),
  );
  const readFollowUps = guardedRead(
    createKinRpcCommand(runtime, {
      label: "kin:watches:follow-ups:read",
      tag: "kin.watches.followUps",
    }),
  );
  const readLog = guardedRead(
    createKinRpcCommand(runtime, { label: "kin:watches:log:read", tag: "kin.watches.log" }),
  );
  return {
    /** Every watch the reader may see, or one record's. */
    watches: createKinQueryAtomFamily(runtime, {
      label: "kin:watches",
      execute: Effect.fn("KinClient.watches")(function* (input: KinWatchesListInput) {
        return yield* readList(input);
      }),
      staleTimeMs: 30_000,
      refreshTrigger: (target: {
        readonly environmentId: EnvironmentId;
        readonly input: KinWatchesListInput;
      }) => refreshOn("watches")(target),
    }),
    /** The one-time follow-ups agents promised that the reader may see, soonest first. */
    followUps: createKinQueryAtomFamily(runtime, {
      label: "kin:watches:follow-ups",
      execute: readFollowUps,
      staleTimeMs: 30_000,
      refreshTrigger: (target: {
        readonly environmentId: EnvironmentId;
        readonly input: KinWatchesFollowUpsInput;
      }) => refreshOn("watches")(target),
    }),
    /** One day of What Kin checked. */
    watchLog: createKinQueryAtomFamily(runtime, {
      label: "kin:watches:log",
      execute: Effect.fn("KinClient.watchLog")(function* (input: KinWatchesLogInput) {
        return yield* readLog(input);
      }),
      staleTimeMs: 30_000,
      refreshTrigger: (target: {
        readonly environmentId: EnvironmentId;
        readonly input: KinWatchesLogInput;
      }) => refreshOn("watches")(target),
    }),
    /** Look now: a second tap before the look runs queues nothing more. */
    watchLook: createKinRpcCommand(runtime, {
      label: "kin:watch:look",
      tag: "kin.watches.look",
      concurrency: { mode: "singleFlight", key: ({ input }) => input.watchId },
    }),
    stopFollowUp: createKinRpcCommand(runtime, {
      label: "kin:watch:stop-follow-up",
      tag: "kin.watches.stopFollowUp",
      concurrency: { mode: "singleFlight", key: ({ input }) => input.itemId },
    }),
    watchStop: createKinRpcCommand(runtime, {
      label: "kin:watch:stop",
      tag: "kin.watches.stop",
      concurrency: { mode: "singleFlight", key: ({ input }) => input.watchId },
    }),
    watchAgain: createKinRpcCommand(runtime, {
      label: "kin:watch:again",
      tag: "kin.watches.again",
      concurrency: { mode: "singleFlight", key: ({ input }) => input.watchId },
    }),
  };
}
