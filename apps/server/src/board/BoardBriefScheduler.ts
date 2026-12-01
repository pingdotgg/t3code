import type {
  BoardBriefCandidate,
  BoardCard,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as BoardBrief from "./BoardBrief.ts";
import * as BoardService from "./BoardService.ts";

/** When the brief is written each morning unless the user picked another time. */
const DEFAULT_BRIEF_TIME = "08:30";

const pad = (n: number) => String(n).padStart(2, "0");

/** A calendar day and time of day from clock parts (months counted from 1). */
export function localClock(parts: {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}): { readonly day: string; readonly time: string } {
  return {
    day: `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`,
    time: `${pad(parts.hour)}:${pad(parts.minute)}`,
  };
}

const daysUntil = (day: string, today: string) =>
  Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);

/**
 * What could be on today's list, as the 今天 page lists it: cards to check, questions to answer,
 * the user's own ready work, then agent tasks that can start. Due dates come first within each.
 */
export function briefCandidates(
  cards: ReadonlyArray<BoardCard>,
  today: string,
  activity: (card: BoardCard) => ReadonlyArray<"working" | "waiting" | "idle">,
): Array<BoardBriefCandidate> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const live = cards.filter((card) => card.archivedAt === null && !card.draft);
  const hasTasks = new Set(live.flatMap((card) => card.parentCardId ?? []));
  const dueOf = (card: BoardCard) =>
    card.dueDate ??
    (card.parentCardId === null ? null : (byId.get(card.parentCardId)?.dueDate ?? null));
  const dueHint = (card: BoardCard) => {
    const due = dueOf(card);
    if (due === null) return null;
    const days = daysUntil(due, today);
    if (days < 0) return `${-days} days overdue`;
    if (days === 0) return "due today";
    return days <= 2 ? `due in ${days} days` : null;
  };
  const ready = (card: BoardCard) =>
    card.column === "todo" &&
    card.blockedBy.every((id) => {
      const blocker = byId.get(id);
      return blocker === undefined || blocker.archivedAt !== null || blocker.column === "done";
    });
  const groups: Array<Array<BoardBriefCandidate>> = [[], [], [], []];
  const ordered = live.toSorted(
    (a, b) =>
      (dueOf(a) ?? "9999").localeCompare(dueOf(b) ?? "9999") ||
      a.createdAt.localeCompare(b.createdAt),
  );
  for (const card of ordered) {
    const activities = activity(card);
    if (card.column === "review") {
      groups[0]?.push({
        cardId: card.id,
        action: "review",
        hint: dueHint(card) ?? "an agent stopped and waits for a check",
      });
    } else if (
      card.column === "doing" &&
      activities.includes("waiting") &&
      !activities.includes("working")
    ) {
      groups[1]?.push({ cardId: card.id, action: "answer", hint: "an agent asked a question" });
    } else if (ready(card) && !hasTasks.has(card.id)) {
      const hint = dueHint(card) ?? (card.blockedBy.length > 0 ? "what it waited on finished" : "");
      if (card.executor === "human") {
        groups[2]?.push({ cardId: card.id, action: "do", hint });
      } else if (card.parentCardId !== null || card.threadIds.length > 0) {
        groups[3]?.push({
          cardId: card.id,
          action: card.threadIds.length > 0 ? "continue" : "start",
          hint,
        });
      } else if (dueHint(card) !== null) {
        groups[2]?.push({ cardId: card.id, action: "do", hint });
      }
    }
  }
  // As the 今天 page orders them: ready work with no date and nothing just finished waits behind
  // the rest. The two must pick the same set, or the page asks the model again.
  const offered = groups.flat();
  const urgent = offered.filter(
    (item) => item.hint !== "" || item.action === "review" || item.action === "answer",
  );
  const calm = offered.filter((item) => !urgent.includes(item));
  return [...urgent, ...calm].slice(0, 15);
}

/** After a failed attempt the model is asked again only after this long, and so many times a day. */
const RETRY_AFTER_MS = 30 * 60_000;
const ATTEMPTS_PER_DAY = 3;

/** Whether this morning's brief is due: its time has come and today has none yet. */
export function briefDue(
  clock: { readonly day: string; readonly time: string },
  briefTime: string,
  lastBriefDay: string | null,
): boolean {
  return clock.time >= briefTime && lastBriefDay !== clock.day;
}

/** Writes the day's brief at the user's chosen time, so it is ready when the board is opened. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const briefs = yield* BoardBrief.BoardBriefService;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;

    const pref = (key: string) =>
      sql<{ value: string }>`SELECT value FROM board_prefs WHERE pref_key = ${key}`.pipe(
        Effect.map((rows) => rows[0]?.value ?? null),
      );
    // Today's attempts. A failed one writes no brief, so without this a provider outage would
    // ask the model again every minute for the rest of the day.
    let attempts = { day: "", count: 0, lastAt: 0 };

    const tick = Effect.gen(function* () {
      if ((yield* pref(BoardService.BRIEF_PREF)) === "false") return;
      const now = yield* DateTime.now;
      // The server's own time zone: the board runs on the user's machine.
      const clock = localClock(DateTime.toParts(DateTime.setZone(now, DateTime.zoneMakeLocal())));
      const nowMs = DateTime.toEpochMillis(now);
      if (
        attempts.day === clock.day &&
        (attempts.count >= ATTEMPTS_PER_DAY || nowMs - attempts.lastAt < RETRY_AFTER_MS)
      ) {
        return;
      }
      const time = (yield* pref(BoardService.BRIEF_TIME_PREF)) ?? DEFAULT_BRIEF_TIME;
      const last = (yield* sql<{ day: string }>`
        SELECT day FROM board_briefs ORDER BY day DESC LIMIT 1
      `)[0]?.day;
      if (!briefDue(clock, time, last ?? null)) return;
      const { cards } = yield* board.list();
      const shells = new Map<string, OrchestrationV2ThreadShell | null>();
      for (const threadId of new Set(cards.flatMap((card) => card.threadIds))) {
        shells.set(
          threadId,
          yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
        );
      }
      const candidates = briefCandidates(cards, clock.day, (card) =>
        card.threadIds.map((id) => {
          const shell = shells.get(id);
          return shell === null || shell === undefined || shell.deletedAt !== null
            ? "idle"
            : BoardService.threadBoardActivity(shell);
        }),
      );
      // Nothing to plan asks no model, so it is no attempt.
      if (candidates.length === 0) return;
      attempts = {
        day: clock.day,
        count: (attempts.day === clock.day ? attempts.count : 0) + 1,
        lastAt: nowMs,
      };
      const locale = (yield* pref(BoardBrief.BRIEF_LOCALE_PREF)) ?? "en";
      yield* briefs.brief({ day: clock.day, locale, candidates }, cards);
    });

    yield* forkParked(
      tick.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning("board brief could not be written on schedule", { cause }),
        ),
        Effect.repeat(Schedule.spaced("1 minute")),
      ),
    );
  }),
);
