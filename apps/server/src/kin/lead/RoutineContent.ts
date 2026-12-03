import {
  KinChatId,
  KinEvent,
  KinMessageId,
  KinOrgId,
  KinPersonId,
  KinRoutineCard,
  KinWidgetId,
  type KinAgentId,
  type KinLeadRoutine,
  type KinWidget,
  type MemoryItemHead,
  ThreadId,
  formatKinWhen,
  KIN_TEXT_LOCALE,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import * as Hub from "../chat/KinChatHub.ts";
import * as Repository from "../chat/KinChatRepository.ts";
import * as Chat from "../chat/KinChatService.ts";
import { dreamRetryPending } from "../dreaming/retryWindow.ts";
import { memoryDateMillis, openBy, reviewOverdueBy } from "../memory/frontMatter.ts";
import * as Memory from "../memory/Memory.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import { ownerLevelPeople, ownerLevelSql } from "../people/KinAccess.ts";
import { readNowState } from "../pulse/nowState.ts";
import { KinDeferralGithubReader } from "../triggers/deferralGithub.ts";
import { deferralWidgetId } from "../triggers/deferrals.ts";
import { withRuns } from "../triggers/deferralRuns.ts";
import { draftOpening } from "../work/draftOpening.ts";
import { KIN_OWNER_LEVEL, viewerOfPeople } from "../work/teamView.ts";
import { dayRecord, dayRecordEmpty, shownDay } from "./dayRecord.ts";
import {
  renderRoutine,
  routineEmpty,
  type EveningFacts,
  type MorningFacts,
  type RoutineGithubGap,
  type RoutineHeader,
  type RoutineRow,
} from "./routines.ts";
import { DAY_MS } from "../durations.ts";

type RoutineEvent = Extract<KinEvent, { readonly _tag: "routine" }>;

export interface KinRoutineGithubState {
  readonly reviews: ReadonlyArray<{
    readonly repo: string;
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly teams?: ReadonlyArray<string>;
  }>;
  readonly ciRed: ReadonlyArray<{ readonly repo: string; readonly branch: string }>;
  readonly failedRepos: number;
  /** Repos with more open PRs than one page; their review list may be incomplete. */
  readonly truncatedRepos: number;
  readonly repos: number;
}
export interface KinRoutineGithubReaderShape {
  /** Read-only; per-repo failures are counted, never raised. */
  readonly read: (orgId: KinOrgId, login: string | null) => Effect.Effect<KinRoutineGithubState>;
}
// githubReaders.ts provides this when the Kin App is configured; without it the brief says so.
export const KinRoutineGithubReader = Context.Reference<KinRoutineGithubReaderShape | null>(
  "t3/kin/lead/RoutineContent/KinRoutineGithubReader",
  { defaultValue: () => null },
);

export class KinRoutineContentError extends Schema.TaggedError<KinRoutineContentError>()(
  "KinRoutineContentError",
  { orgId: KinOrgId, cause: Schema.Defect() },
) {}

/** A brief or summary's facts, gathered by the server, and the card that carries them. */
export interface PreparedRoutine {
  readonly widgetId: KinWidgetId;
  readonly chatId: KinChatId;
  /** The server's own text: the lead's facts, and Kin's line when the lead can't write it. */
  readonly body: string;
  readonly state: unknown;
}

/**
 * Morning briefs and evening summaries for the lead owner's direct chat. The lead writes them
 * from `prepare`'s facts; `post` is the server's own line, for when it can't.
 */
export class KinRoutineContent extends Context.Service<
  KinRoutineContent,
  {
    /** Null when there is nothing to write: posted already, no live lead, or no fact to report. */
    readonly prepare: (
      agentId: KinAgentId,
      event: RoutineEvent,
    ) => Effect.Effect<PreparedRoutine | null, KinRoutineContentError>;
    /**
     * Posts the server's line with the card; `note` is added to it, such as why Kin sent it.
     * A routine with no fact to report posts nothing.
     */
    readonly post: (
      agentId: KinAgentId,
      event: RoutineEvent,
      note?: string,
    ) => Effect.Effect<KinWidget | null, KinRoutineContentError>;
    /** The morning brief's sections as JSON, for the morning check-in; null with no live lead. */
    readonly morningFacts: (
      orgId: KinOrgId,
      agentId: KinAgentId,
      wakeupId?: string,
    ) => Effect.Effect<string | null, KinRoutineContentError>;
    /**
     * The evening summary's sections as JSON, for the evening check-in; null with no live lead or
     * nothing to sum up today.
     */
    readonly eveningFacts: (
      orgId: KinOrgId,
      agentId: KinAgentId,
      wakeupId?: string,
    ) => Effect.Effect<string | null, KinRoutineContentError>;
  }
>()("t3/kin/lead/RoutineContent/KinRoutineContent") {}

const GITHUB_BUDGET = "10 seconds";
const STUCK: ReadonlySet<string> = new Set(["needs_decision", "blocked", "failed"]);
/** Tasks agents delegated, by their cards updated since `since`: Kin's own copy of T3's state. */
const taskCards = (sql: SqlClient.SqlClient, orgId: KinOrgId, since: number) =>
  sql<{
    title: string;
    status: string;
    link: string | null;
    thread: string | null;
    starter: string | null;
  }>`
    SELECT json_extract(w.state_json, '$.title') AS title,
      json_extract(w.state_json, '$.status') AS status,
      json_extract(w.state_json, '$.pullRequests[0].url') AS link,
      json_extract(w.state_json, '$.threadId') AS thread, a.display_name AS starter
    FROM kin_widgets w
    LEFT JOIN kin_messages m ON m.org_id = w.org_id AND m.message_id = w.message_id
    LEFT JOIN kin_agents a ON a.org_id = m.org_id AND a.agent_id = m.author_agent_id
    WHERE w.org_id = ${orgId} AND w.type = 'task' AND w.closed_at IS NULL
      AND w.updated_at >= ${DateTime.formatIso(DateTime.makeUnsafe(since))}
    ORDER BY w.updated_at, w.widget_id`;
/** Done tasks whose child thread the evening reads for what it found; older ones name only who started them. */
const OUTCOMES_CAP = 8;
const OUTCOME_CHARS = 240;
const outcomeNote = (starter: string | null, found: string | null | undefined) => {
  const who = starter === null ? "An agent's task" : `${starter}'s task`;
  if (found === undefined) return who;
  if (found === null) return `${who}; Avalon Flow couldn't read what it found`;
  const whole = found.trim().replace(/\s+/g, " ");
  const opening = draftOpening(whole, OUTCOME_CHARS - 1);
  return opening.length === whole.length
    ? `${who}; it reported: ${whole}`
    : `${who}; it reported (${Array.from(whole).length} characters, this is the start): ${opening.replace(/…$/, "")}…`;
};
const decodeTokens = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        turnTokenUsage: Schema.optional(
          Schema.Struct({
            inputTokens: Schema.optional(Schema.Number),
            cachedInputTokens: Schema.optional(Schema.Number),
          }),
        ),
      }),
    ),
  ),
);
const encodeCard = Schema.encodeEffect(KinRoutineCard);
const encodeFacts = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isPostable = (routine: KinLeadRoutine): routine is "morning_brief" | "evening_summary" =>
  routine === "morning_brief" || routine === "evening_summary";
export const isRoutineContent = (event: KinEvent): event is RoutineEvent =>
  event._tag === "routine" && isPostable(event.routine);
const routineWidgetId = (orgId: KinOrgId, event: RoutineEvent) =>
  KinWidgetId.make(`routine:${orgId}:${event.eventId}`);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const memory = yield* Memory.Memory;
  const cache = yield* MemoryCache.MemoryCache;
  const chat = yield* Chat.KinChatService;
  const repo = yield* Repository.KinChatRepository;
  const hub = yield* Hub.KinChatHub;
  const reader = yield* KinRoutineGithubReader;
  const linkReader = yield* KinDeferralGithubReader;
  const threads = yield* ThreadManagement.ThreadManagementService;

  // The last assistant message of the child thread's latest run; null when it can't be read or has none.
  const taskFound = Effect.fn("KinRoutineContent.taskFound")(
    function* (thread: string | null) {
      if (thread === null) return null;
      const threadId = ThreadId.make(thread);
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { latestRunLimit: 1 });
      const latest = runs.at(-1);
      if (latest === undefined) return null;
      const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["assistant"],
        messageRunIds: [latest.id],
      });
      return (
        messages.findLast((message) => !message.streaming && message.text.trim() !== "")?.text ??
        null
      );
    },
    Effect.catchCause(() => Effect.succeed(null)),
  );

  const lead = Effect.fn("KinRoutineContent.lead")(function* (
    orgId: KinOrgId,
    agentId: KinAgentId,
  ) {
    const [row] = yield* sql<{
      chatId: string;
      personId: string;
      login: string | null;
      ownerLevel: number;
    }>`
      SELECT l.owner_chat_id AS "chatId", a.owner_person_id AS "personId", p.github_login AS login,
        ${sql.literal(ownerLevelSql("a.org_id", "a.owner_person_id"))} AS "ownerLevel"
      FROM kin_leads l
      JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
      JOIN kin_chats c ON c.org_id = l.org_id AND c.chat_id = l.owner_chat_id
      LEFT JOIN kin_people p ON p.org_id = a.org_id AND p.person_id = a.owner_person_id
      WHERE l.org_id = ${orgId} AND l.agent_id = ${agentId}
        AND a.role = 'lead' AND a.retired_at IS NULL
      ORDER BY l.agent_id`;
    return row;
  });

  const gather = Effect.fn("KinRoutineContent.gather")(function* (
    orgId: KinOrgId,
    event: { readonly routine: "morning_brief" | "evening_summary"; readonly agentId: KinAgentId },
    owner: {
      readonly personId: string;
      readonly login: string | null;
      readonly ownerLevel: number;
    },
    checkIn?: { readonly wakeupId?: string },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const zone = yield* cache.ownerTimeZone(orgId);
    const local = DateTime.makeZonedUnsafe(now, { timeZone: zone });
    const dayStart = DateTime.toEpochMillis(DateTime.startOf(local, "day"));
    const tomorrowStart = DateTime.add(DateTime.startOf(local, "day"), { days: 1 });
    const dayEnd = DateTime.toEpochMillis(tomorrowStart);
    const day = DateTime.formatIsoDate(local);
    const dayOf = (ms: number) =>
      DateTime.formatIsoDate(DateTime.makeZonedUnsafe(ms, { timeZone: zone }));
    const dayLabel = (ms: number) => formatKinWhen(ms, "day", { zone, locale: KIN_TEXT_LOCALE });
    const timeLabel = (ms: number) => formatKinWhen(ms, "time", { zone, locale: KIN_TEXT_LOCALE });

    const withLiveState = checkIn !== undefined && owner.ownerLevel === 1;
    const written = (ms: number) => {
      const days = (Date.parse(day) - Date.parse(dayOf(ms))) / DAY_MS;
      const age =
        days === 0
          ? "today"
          : days === 1
            ? "1 day ago"
            : days === -1
              ? "in 1 day"
              : days < 0
                ? `in ${-days} days`
                : `${days} days ago`;
      return `${dayLabel(ms)}, ${age}`;
    };
    const links = new Set<string>();
    const withNow = Effect.fn("KinRoutineContent.withNow")(function* (
      rows: Omit<MorningFacts, "now"> | Omit<EveningFacts, "now">,
    ) {
      if (!withLiveState) return rows;
      for (const row of rows.routine === "morning_brief" ? rows.reviews : rows.done)
        if (row.link !== undefined) links.add(row.link);
      const state = yield* readNowState({
        orgId,
        owner: KinPersonId.make(owner.personId),
        at: now,
        zone,
        links: [...links],
        ...checkIn,
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(KinDeferralGithubReader, linkReader),
      );
      return rows.routine === "morning_brief"
        ? ({ ...rows, now: state } satisfies MorningFacts)
        : ({ ...rows, now: state } satisfies EveningFacts);
    });

    // Deferrals as their runs make them: moved or cancelled by a tap, or already handed over.
    const all = yield* withRuns(
      orgId,
      (yield* memory.query(orgId, {}, { lead: event.agentId })).filter(
        (item) => item.orgId === orgId && !item.duplicate,
      ),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const live = all.filter((item) => openBy(item, now));
    const due = (item: MemoryItemHead) => memoryDateMillis(item.due);
    const byDue = (a: MemoryItemHead, b: MemoryItemHead) =>
      due(a) - due(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const dueBetween = (from: number, until: number) =>
      live
        .filter(
          (item) =>
            (item.kind === "deferral" || item.kind === "commitment") &&
            due(item) >= from &&
            due(item) < until,
        )
        .toSorted(byDue);
    const row = (item: MemoryItemHead, note?: string): RoutineRow => {
      if (withLiveState) for (const link of item.links) links.add(link);
      return {
        title: item.title,
        itemId: item.id,
        ...(note === undefined ? {} : { note }),
        ...(item.links[0] === undefined ? {} : { link: item.links[0] }),
        ...(withLiveState ? { written: written(memoryDateMillis(item.recorded_at)) } : {}),
      };
    };

    const waitingRows = yield* sql<{ reason: string; createdAt: string; body: string | null }>`
      SELECT w.reason, w.created_at AS "createdAt", m.body
      FROM kin_waiting w
      LEFT JOIN kin_messages m ON m.org_id = w.org_id AND m.message_id = w.message_id
      WHERE w.org_id = ${orgId} AND w.person_id = ${owner.personId} AND w.resolved_at IS NULL
      ORDER BY w.created_at, w.waiting_id`;
    const waiting = waitingRows.map((waitingRow): RoutineRow => {
      const body = waitingRow.body ?? waitingRow.reason;
      const created = Date.parse(waitingRow.createdAt);
      const note = `${waitingRow.reason}, since ${dayLabel(created)}`;
      if (!withLiveState) return { title: body, note };
      const whole = body.trim();
      const [first = ""] = whole.split(/\r?\n[^\S\r\n]*\r?\n/, 1);
      const title = Array.from(first).slice(0, 280).join("");
      return {
        title,
        note,
        written: written(created),
        ...(title.length < whole.length ? { more: true } : {}),
      };
    });
    const budgetUnits = Effect.fn("KinRoutineContent.budgetUnits")(function* (budgetDay: string) {
      const [budget] = yield* sql<{ units: number }>`
        SELECT lead_units + worker_units AS units FROM kin_budget
        WHERE org_id = ${orgId} AND day = ${budgetDay} ORDER BY day`;
      return budget?.units ?? null;
    });

    if (event.routine === "morning_brief") {
      const dueToday = yield* Effect.forEach(dueBetween(dayStart, dayEnd), (item) =>
        Effect.gen(function* () {
          const base = row(item, `${timeLabel(due(item))}, ${item.owner ?? item.said_by}`);
          if (item.kind !== "deferral") return base;
          const widgetId = KinWidgetId.make(deferralWidgetId(orgId, item.id));
          const card = yield* repo.getWidget({ orgId, widgetId });
          return Option.isSome(card) &&
            card.value.type === "deferral" &&
            card.value.closedAt === null
            ? { ...base, widgetId }
            : base;
        }),
      );
      const pinged = new Set(
        (yield* sql<{ itemId: string }>`
          SELECT DISTINCT item_id AS "itemId" FROM kin_ping_ledger
          WHERE org_id = ${orgId} ORDER BY item_id`).map((ping) => ping.itemId),
      );
      const overdue = live
        .filter((item) => item.kind === "commitment" && due(item) < dayStart)
        .toSorted(byDue)
        .map((item) =>
          row(
            item,
            `since ${dayLabel(due(item))}, ${pinged.has(item.id) ? "pinged" : "no ping yet"}`,
          ),
        );
      const objectives = live
        .filter((item) => item.kind === "objective" && due(item) < dayEnd + 7 * DAY_MS)
        .toSorted(byDue)
        .map((item) =>
          row(
            item,
            due(item) < now ? `overdue since ${dayLabel(due(item))}` : `due ${dayLabel(due(item))}`,
          ),
        );
      const tasks = yield* taskCards(sql, orgId, now - DAY_MS);
      const tasksBlocked = tasks.flatMap((task): ReadonlyArray<RoutineRow> =>
        STUCK.has(task.status) ? [{ title: task.title, note: task.status.replace("_", " ") }] : [],
      );
      const [postponed] = yield* sql<{ n: number }>`
        SELECT COUNT(*) AS n FROM kin_events
        WHERE org_id = ${orgId} AND state = 'queued' AND budget_deferred = 1 ORDER BY n`;
      const github =
        reader === null
          ? Option.none()
          : yield* reader.read(orgId, owner.login).pipe(Effect.timeoutOption(GITHUB_BUDGET));
      const pastReview = live
        .filter((item) => reviewOverdueBy(item, now))
        .toSorted(
          (a, b) =>
            memoryDateMillis(a.review_by) - memoryDateMillis(b.review_by) ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )
        .slice(0, 3)
        .map((item) => row(item, `review by ${item.review_by}`));
      const githubGaps = Option.match(github, {
        onNone: (): ReadonlyArray<RoutineGithubGap> => ["unread_repos"],
        onSome: (state) => [
          ...(state.failedRepos > 0 ? (["unread_repos"] as const) : []),
          ...(state.truncatedRepos > 0 ? (["more_pulls"] as const) : []),
        ],
      });
      const facts: Omit<MorningFacts, "now"> = {
        routine: "morning_brief",
        dueToday,
        // Mondays also look ahead to the rest of the owner's week.
        dueThisWeek:
          DateTime.getPart(local, "weekDay") === 1
            ? dueBetween(
                dayEnd,
                DateTime.toEpochMillis(DateTime.add(tomorrowStart, { days: 6 })),
              ).map((item) =>
                row(
                  item,
                  `${dayLabel(due(item))} ${timeLabel(due(item))}, ${item.owner ?? item.said_by}`,
                ),
              )
            : [],
        overdue,
        waiting,
        reviews: Option.match(github, {
          onNone: () => [],
          onSome: (state) =>
            state.reviews.map((pull) => ({
              title: `${pull.repo}#${pull.number} ${pull.title}`,
              link: pull.url,
              ...(pull.teams === undefined
                ? {}
                : { note: `Review requested from the team: ${pull.teams.join(", ")}` }),
            })),
        }),
        ciRed: Option.match(github, {
          onNone: () => [],
          onSome: (state) => state.ciRed.map((red) => ({ title: `${red.repo} ${red.branch}` })),
        }),
        github:
          reader === null
            ? "off"
            : [...githubGaps, ...(owner.login === null ? (["no_login"] as const) : [])],
        objectives,
        tasksRunning: tasks.filter((task) => task.status === "working").length,
        tasksBlocked,
        postponed: postponed?.n ?? 0,
        yesterdayUnits: yield* budgetUnits(dayOf(dayStart - 1)),
        pastReview,
      };
      return { day, dayLabel, timeLabel, facts: yield* withNow(facts), dayStart, dayEnd };
    }

    const doneCards = (yield* taskCards(sql, orgId, dayStart)).filter(
      (task) => task.status === "done",
    );
    const done = yield* Effect.forEach(doneCards, (task, index) =>
      Effect.gen(function* () {
        const found =
          index < doneCards.length - OUTCOMES_CAP ? undefined : yield* taskFound(task.thread);
        return {
          title: task.title,
          note: outcomeNote(task.starter, found),
          ...(task.link === null ? {} : { link: task.link }),
        } satisfies RoutineRow;
      }),
    );
    const recordedToday = (item: MemoryItemHead) => {
      const recorded = memoryDateMillis(item.recorded_at);
      return recorded >= dayStart && recorded < dayEnd;
    };
    const moved = live.flatMap((item): ReadonlyArray<RoutineRow> => {
      if (item.movedAt !== undefined && item.movedAt >= dayStart && item.movedAt < dayEnd)
        return [row(item, `now ${dayLabel(due(item))}`)];
      if (!recordedToday(item)) return [];
      const previous = all.find((old) => old.superseded_by === item.id && old.due !== item.due);
      return previous === undefined || !Number.isFinite(due(item))
        ? []
        : [row(item, `now ${dayLabel(due(item))}`)];
    });
    const missed = dueBetween(dayStart, now)
      .filter((item) => item.started === undefined)
      .map((item) => row(item, `was due ${timeLabel(due(item))}, still open`));
    const [failed] = yield* sql<{ n: number }>`
      SELECT COUNT(*) AS n FROM kin_wakeups
      WHERE org_id = ${orgId} AND status IN ('failed', 'timed_out') AND kind = 'turn'
        AND started_at >= ${dayStart}
      ORDER BY n`;
    const [failedDream] = yield* sql<{ ownerDate: string; status: string }>`
      SELECT owner_date AS "ownerDate", status FROM kin_dream_runs
      WHERE org_id = ${orgId} AND owner_date = ${day} AND status = 'failed'`;
    const failedDreams =
      failedDream === undefined ||
      (yield* dreamRetryPending(orgId, failedDream, now).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      ))
        ? 0
        : 1;
    const charges = yield* sql<{ tokens: string }>`
      SELECT c.tokens_json AS tokens FROM kin_budget_charges c
      WHERE c.org_id = ${orgId} AND c.day = ${day}
        AND NOT EXISTS (SELECT 1 FROM kin_wakeups w
          WHERE w.org_id = c.org_id AND w.wakeup_id = c.wakeup_id AND w.kind = 'upkeep')
      ORDER BY c.wakeup_id`;
    let input = 0;
    let cached = 0;
    for (const charge of charges)
      for (const turn of Option.getOrElse(decodeTokens(charge.tokens), () => [])) {
        const incoming = turn.turnTokenUsage?.inputTokens ?? 0;
        if (!Number.isFinite(incoming) || incoming <= 0) continue;
        input += incoming;
        cached += Math.min(incoming, Math.max(0, turn.turnTokenUsage?.cachedInputTokens ?? 0));
      }
    const facts: Omit<EveningFacts, "now"> = {
      routine: "evening_summary",
      done,
      slipped: [...moved, ...missed],
      promised: live
        .filter((item) => item.kind === "commitment" && recordedToday(item))
        .map((item) => row(item, item.said_by)),
      waiting,
      dueTomorrow: dueBetween(dayEnd, dayEnd + DAY_MS).map((item) =>
        row(item, timeLabel(due(item))),
      ),
      units: yield* budgetUnits(day),
      cacheHitRate: input === 0 ? null : cached / input,
      failedWakeups: failed?.n ?? 0,
      failedDreams,
    };
    return { day, dayLabel, timeLabel, facts: yield* withNow(facts), dayStart, dayEnd };
  });

  const prepare = Effect.fn("KinRoutineContent.prepare")(
    function* (agentId: KinAgentId, event: RoutineEvent) {
      const orgId = event.orgId;
      if (!isPostable(event.routine) || event.agentId !== agentId) return null;
      const routine = event.routine;
      const widgetId = routineWidgetId(orgId, event);
      if (Option.isSome(yield* repo.getWidget({ orgId, widgetId }))) return null;
      const owner = yield* lead(orgId, agentId);
      if (owner === undefined) return null;
      const gathered = yield* gather(orgId, { ...event, routine }, owner);
      const dueMs = event.dueAt === undefined ? null : DateTime.toEpochMillis(event.dueAt);
      const header: RoutineHeader = {
        day: gathered.day,
        dayLabel: gathered.dayLabel(yield* Clock.currentTimeMillis),
        dueLabel: dueMs === null ? null : gathered.timeLabel(dueMs),
        lateByMs: event.lateByMs ?? 0,
        folded: (event.foldedRoutines ?? []).map((fold) => ({
          routine: fold.routine,
          dayLabel: gathered.dayLabel(DateTime.toEpochMillis(fold.dueAt)),
        })),
      };
      const { body, card, empty } = renderRoutine(header, gathered.facts);
      if (empty) return null;
      return {
        widgetId,
        chatId: KinChatId.make(owner.chatId),
        body,
        state: yield* encodeCard(card),
      } satisfies PreparedRoutine;
    },
    (effect, _agentId, event) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new KinRoutineContentError({
              orgId: event.orgId,
              cause: isSqlError(cause)
                ? toPersistenceSqlError("KinRoutineContent.prepare")(cause)
                : cause,
            }),
        ),
      ),
  );

  const post = Effect.fn("KinRoutineContent.post")(
    function* (agentId: KinAgentId, event: RoutineEvent, note?: string) {
      const orgId = event.orgId;
      if (!isPostable(event.routine) || event.agentId !== agentId) return null;
      const routine = event.routine;
      const widgetId = routineWidgetId(orgId, event);
      const existing = yield* repo.getWidget({ orgId, widgetId });
      if (Option.isSome(existing)) return existing.value;
      const owner = yield* lead(orgId, agentId);
      if (owner === undefined) return null;
      // Memory takes its own lock, so facts are read before the write transaction.
      const gathered = yield* gather(orgId, { ...event, routine }, owner);
      const dueMs = event.dueAt === undefined ? null : DateTime.toEpochMillis(event.dueAt);
      const header: RoutineHeader = {
        day: gathered.day,
        dayLabel: gathered.dayLabel(yield* Clock.currentTimeMillis),
        dueLabel: dueMs === null ? null : gathered.timeLabel(dueMs),
        lateByMs: event.lateByMs ?? 0,
        folded: (event.foldedRoutines ?? []).map((fold) => ({
          routine: fold.routine,
          dayLabel: gathered.dayLabel(DateTime.toEpochMillis(fold.dueAt)),
        })),
      };
      const rendered = renderRoutine(header, gathered.facts);
      if (rendered.empty) return null;
      const body = note === undefined ? rendered.body : `${rendered.body}\n\n${note}`;
      const state = yield* encodeCard(rendered.card);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const again = yield* repo.getWidget({ orgId, widgetId });
          if (Option.isSome(again)) return again.value;
          // The chat is re-read here so the post lands only in this org's live owner chat.
          const current = yield* lead(orgId, agentId);
          if (current === undefined) return null;
          const { message } = yield* chat.notice({
            orgId,
            chatId: KinChatId.make(current.chatId),
            messageId: KinMessageId.make(widgetId),
            audience: "owner",
            body,
          });
          const widget: KinWidget = {
            orgId,
            chatId: message.chatId,
            widgetId,
            messageId: message.messageId,
            widgetClass: "native",
            type: "routine",
            revision: 1,
            state,
            source: null,
            feed: null,
            awaiting: [],
            pinnedAt: null,
            closedAt: null,
            updatedAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
          };
          yield* repo.insertWidget({ ...widget, audience: "owner" });
          yield* sql.afterCommit(hub.publish({ type: "widget.updated", orgId, widget }));
          return widget;
        }),
      );
    },
    (effect, _agentId, event) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new KinRoutineContentError({
              orgId: event.orgId,
              cause: isSqlError(cause)
                ? toPersistenceSqlError("KinRoutineContent.post")(cause)
                : cause,
            }),
        ),
      ),
  );

  const morningFacts = Effect.fn("KinRoutineContent.morningFacts")(
    function* (orgId: KinOrgId, agentId: KinAgentId, wakeupId?: string) {
      const owner = yield* lead(orgId, agentId);
      if (owner === undefined) return null;
      const gathered = yield* gather(
        orgId,
        { routine: "morning_brief", agentId },
        owner,
        wakeupId === undefined ? {} : { wakeupId },
      );
      return gathered.facts.routine === "morning_brief" ? yield* encodeFacts(gathered.facts) : null;
    },
    (effect, orgId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new KinRoutineContentError({
              orgId,
              cause: isSqlError(cause)
                ? toPersistenceSqlError("KinRoutineContent.morningFacts")(cause)
                : cause,
            }),
        ),
      ),
  );

  const eveningFacts = Effect.fn("KinRoutineContent.eveningFacts")(
    function* (orgId: KinOrgId, agentId: KinAgentId, wakeupId?: string) {
      const owner = yield* lead(orgId, agentId);
      if (owner === undefined) return null;
      const gathered = yield* gather(
        orgId,
        { routine: "evening_summary", agentId },
        owner,
        wakeupId === undefined ? {} : { wakeupId },
      );
      if (gathered.facts.routine !== "evening_summary") return null;
      const viewer = (yield* ownerLevelPeople(orgId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      )).has(owner.personId)
        ? KIN_OWNER_LEVEL
        : viewerOfPeople([KinPersonId.make(owner.personId)]);
      const today = yield* dayRecord({
        orgId,
        from: gathered.dayStart,
        until: gathered.dayEnd,
        viewer,
        agentId,
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      if (routineEmpty(gathered.facts) && dayRecordEmpty(today)) return null;
      return yield* encodeFacts({ ...gathered.facts, today: shownDay(today) });
    },
    (effect, orgId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new KinRoutineContentError({
              orgId,
              cause: isSqlError(cause)
                ? toPersistenceSqlError("KinRoutineContent.eveningFacts")(cause)
                : cause,
            }),
        ),
      ),
  );

  return KinRoutineContent.of({ prepare, post, morningFacts, eveningFacts });
});

export const layer = Layer.effect(KinRoutineContent, make).pipe(Layer.provide(MemoryCache.layer));
