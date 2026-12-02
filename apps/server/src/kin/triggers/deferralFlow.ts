import { makeDeferralReads } from "../handler/kinds/reminder.ts";
import {
  KinDeferralCard,
  KinMemoryItemId,
  KinMessageId,
  KinOrgId,
  KinPersonId,
  type KinTriggerFired,
  type KinTriggerFireId,
  type MemoryItemHead,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError } from "effect/sql/SqlError";

import { PersistenceDecodeError, toPersistenceSqlError } from "../../persistence/Errors.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as Chat from "../chat/KinChatService.ts";
import { textLocale, type TextClock } from "../work/companyProfile.ts";
import { KinRecords } from "../work/KinRecords.ts";
import * as Memory from "../memory/Memory.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import { readGithubLinks } from "./deferralGithub.ts";
import {
  DeferralSnapshot,
  HEADS_UP_MS,
  ownerDateTime,
  snapshotChanges,
  askCopy,
  decisionActions,
  deferralFingerprint,
  deferralLead,
  promiserLead,
  makeDeferralRedraw,
  deferredSectionOff,
  startsAtLevel,
  makeDeferralCards,
  makeDeferralStarter,
} from "./deferrals.ts";
import * as KinTriggerInbox from "./KinTriggerInbox.ts";
import * as Pings from "./pings.ts";
import { KinPushSender } from "../push/KinPushSender.ts";
import { deliverHeld } from "./heldDelivery.ts";
import { settleDue } from "../questions/openQuestions.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";

export class KinDeferralFlowError extends Schema.TaggedError<KinDeferralFlowError>()(
  "KinDeferralFlowError",
  { orgId: KinOrgId, cause: Schema.Defect() },
) {}

export class KinDeferralFlow extends Context.Service<
  KinDeferralFlow,
  {
    /**
     * Consumes this org's pending deferral starts, asks and chases,
     * then sweeps its pings so chases deliver once quiet hours end.
     */
    readonly drain: (orgId: KinOrgId) => Effect.Effect<void, KinDeferralFlowError>;
  }
>()("t3/kin/triggers/deferralFlow/KinDeferralFlow") {}

/** The run's due time, if the fire still belongs to it. */
function dueForFire(
  run: Effect.Success<ReturnType<Effect.Success<typeof makeDeferralReads>["readRun"]>>,
  phase: "heads_up" | "due",
  fireAt: number,
  now: number,
): number | undefined {
  if (run === undefined || run.dueAt === null) return undefined;
  const dueAt = run.dueAt;
  if (phase === "heads_up")
    return run.onDue === "start" &&
      run.state === "armed" &&
      fireAt === dueAt - HEADS_UP_MS &&
      now < dueAt
      ? dueAt
      : undefined;
  return fireAt === dueAt && run.state === "armed" ? dueAt : undefined;
}

const decodeOnDue = Schema.decodeUnknownEffect(KinDeferralCard.fields.onDue);
const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(DeferralSnapshot));
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(DeferralSnapshot));
const isDecodeError = Schema.is(PersistenceDecodeError);
const isPermanent = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
    if (Schema.isSchemaError(current) || isDecodeError(current)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
};
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const START_LATE_MS = 30 * 60_000;
const SWEEP_EVERY_MS = 60_000;
const RETRY_FIRST_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;
const GIVE_UP_MS = 24 * 60 * 60 * 1000;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const inbox = yield* KinTriggerInbox.KinTriggerInbox;
  const memory = yield* Memory.Memory;
  const cache = yield* MemoryCache.MemoryCache;
  const chat = yield* Chat.KinChatService;
  const pings = yield* Pings.KinPings;
  const ticks = yield* Scheduler.Scheduler;
  const cards = yield* makeDeferralCards;
  const start = yield* makeDeferralStarter;
  const redraw = yield* makeDeferralRedraw;
  const queue = yield* KinEventQueue.KinEventQueue;
  // A question's default that runs its own action writes through it (`settleDue`).
  const records = yield* Effect.serviceOption(KinRecords);
  // Task news held for a banner rings through it (`deliverHeld`).
  const { readRun, readCommitted, cardChat, recordSetAside, skipSetAside } =
    yield* makeDeferralReads;
  const push = Option.getOrUndefined(yield* Effect.serviceOption(KinPushSender));

  // Per process: the 24 h give-up is the durable bound, so a restart only retries sooner.
  const retries = new Map<
    KinOrgId,
    Map<string, { readonly notBefore: number; readonly failures: number }>
  >();
  const sweptAt = new Map<KinOrgId, number>();

  const readItem = (orgId: KinOrgId, itemId: KinMemoryItemId) =>
    memory.readItemQuietly(orgId, itemId, "triggers").pipe(
      Effect.map((item): MemoryItemHead | undefined => item.head),
      Effect.catchTags({
        MemoryNotFound: () => Effect.undefined,
        MemoryDuplicateId: () => Effect.undefined,
      }),
    );
  /** Whether the item asks a person here other than whoever asked for it. */
  const asksAnother = Effect.fn("KinDeferralFlow.asksAnother")(function* (
    orgId: KinOrgId,
    item: MemoryItemHead,
  ) {
    if (item.owner === undefined || item.owner === item.said_by) return false;
    const [person] = yield* sql`SELECT 1 FROM kin_people WHERE org_id = ${orgId}
      AND handle = ${item.owner} AND removed_at IS NULL ORDER BY person_id LIMIT 1`;
    return person !== undefined;
  });

  const prepareChase = Effect.fn("KinDeferralFlow.prepareChase")(function* (
    orgId: KinOrgId,
    item: MemoryItemHead,
    dueAt: number,
    clock: TextClock,
  ) {
    const handle = item.owner ?? item.said_by;
    const [person] = yield* sql<{ personId: string }>`SELECT person_id AS "personId"
      FROM kin_people WHERE org_id = ${orgId} AND handle = ${handle} ORDER BY person_id`;
    const owner = yield* promiserLead(sql, orgId, item);
    if (person === undefined || owner === undefined || item.chat === undefined)
      return `I couldn't chase ${handle}`;
    const put = yield* pings
      .put(
        {
          orgId,
          person: KinPersonId.make(person.personId),
          itemId: item.id,
          chatId: item.chat,
          owner: owner.ownerPersonId,
          ownerChatId: owner.ownerChatId,
          nextStep: `${item.title} was due ${ownerDateTime(dueAt, clock)}. What's the status?`,
        },
        item,
      )
      .pipe(Effect.result);
    if (put._tag === "Failure") {
      yield* Effect.logWarning("Kin deferral chase failed", { orgId, itemId: item.id });
      return `I couldn't chase ${handle}`;
    }
    return null;
  });

  const process = Effect.fn("KinDeferralFlow.process")(function* (
    orgId: KinOrgId,
    fire: KinTriggerFired,
    itemId: KinMemoryItemId,
    phase: "heads_up" | "due",
    now: number,
    clock: TextClock,
  ) {
    const fireAt = Date.parse(fire.dueAt);
    const run = yield* readRun(orgId, itemId).pipe(NodeSqliteClient.readOnly);
    if (run?.onDue === "remind") return "reminder" as const;
    const snapshot = run === undefined ? undefined : yield* decodeSnapshot(run.snapshot);
    const dueAt = dueForFire(run, phase, fireAt, now);
    if (dueAt === undefined || run === undefined || snapshot === undefined)
      return yield* inbox.markConsumed(orgId, [fire.fireId]).pipe(Effect.as(false));

    // Read-only or idempotent I/O; a replay repeats it.
    const committed = yield* readCommitted(orgId, itemId);
    const item = committed?.head;
    const skippedRecord = yield* recordSetAside(orgId, item, now).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      NodeSqliteClient.readOnly,
    );
    const onDue = run.onDue;
    const decodedOnDue = yield* decodeOnDue(onDue);
    const gates: Array<string> = [];
    if (skippedRecord === undefined && onDue === "start") {
      const github = yield* readGithubLinks(orgId, item?.links ?? snapshot.links);
      gates.push(...snapshotChanges(snapshot, item, github));
      gates.push("Avalon Flow asks before every start for now");
    }
    // No memory or GitHub I/O below: the memory lock can wait on this writer.
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (!(yield* KinTriggerInbox.fireOpen(sql, orgId, fire.fireId))) return false;
        const reasons = [...gates];
        const current = yield* readRun(orgId, itemId);
        // Moved or handled since the reads above: classify again on the next tick.
        if (
          current?.onDue !== run.onDue ||
          current.state !== run.state ||
          current.dueAt !== run.dueAt ||
          current.snapshot !== run.snapshot
        )
          return false;
        const title = item?.title ?? itemId;
        if (
          yield* deferredSectionOff(orgId, title, item?.links).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          )
        ) {
          return "section_off" as const;
        }
        if (skippedRecord !== undefined) {
          yield* skipSetAside(orgId, itemId, run, snapshot, skippedRecord, now);
          yield* inbox.markConsumed(orgId, [fire.fireId]);
          return false;
        }
        const lead = yield* deferralLead(sql, orgId, item);
        // A tap's start needs the item's chat and source event, which the run keeps from here on.
        const startable = item !== undefined && lead !== undefined;
        // What the card is drawn from: the links just checked and the committed work, which a
        // tap must still find (`deferralFingerprint`).
        const kept: DeferralSnapshot =
          committed === undefined
            ? snapshot
            : {
                ...snapshot,
                links: committed.head.links,
                source: {
                  ...(committed.head.chat === undefined ? {} : { chat: committed.head.chat }),
                  ...(committed.head.source_event === undefined
                    ? {}
                    : { sourceEvent: committed.head.source_event }),
                },
                drawn: { fingerprint: deferralFingerprint(committed) },
              };
        const card = (phase: "asked" | "started", text: string) => ({
          itemId,
          title,
          dueAt: iso(dueAt),
          onDue: decodedOnDue,
          text,
          phase,
          actions: phase === "started" ? [] : decisionActions(startable),
          ...(lead === undefined ? {} : { agent: lead.name }),
        });
        const setState = Effect.fn("KinDeferralFlow.setState")(function* (state: string) {
          const json = yield* encodeSnapshot(kept);
          yield* sql`UPDATE kin_deferral_runs SET state = ${state}, snapshot_json = ${json},
              updated_at = ${now}
            WHERE org_id = ${orgId} AND item_id = ${itemId} AND due_at = ${dueAt}
              AND state = ${run.state}`;
        });
        const post = Effect.fn("KinDeferralFlow.post")(function* (state: KinDeferralCard) {
          const chatId = yield* cardChat(orgId, item);
          yield* cards.write({ orgId, itemId, state, chatId, now, saidBy: item?.said_by });
        });
        const ask = Effect.fn("KinDeferralFlow.ask")(function* (why: ReadonlyArray<string>) {
          const copy = askCopy({ dueAt, now, clock, startable, why });
          yield* post({ ...card("asked", copy.text), ...copy });
          yield* setState("asked");
        });

        if (onDue === "start") {
          if (lead === undefined) reasons.push("there is no active agent");
          else if (!startsAtLevel(lead.level)) reasons.push("starting work isn't open to me here");
          if (now - dueAt > START_LATE_MS) reasons.push("it's more than 30 minutes late");
          yield* ask(reasons);
        } else if (onDue === "ask") {
          // A promise to ask someone else: its lead asks them itself. Asking the asker is a card.
          const started =
            item !== undefined &&
            (yield* asksAnother(orgId, item)) &&
            (yield* start({
              orgId,
              itemId,
              dueAt,
              card: card("started", ""),
              provenance: { _tag: "system" },
              at: Date.parse(fire.firedAt),
              now,
              from: run.state,
              item,
            }));
          if (!started) yield* ask([]);
        } else if (onDue === "chase") {
          // Inside the transaction, so a chased run always has its ping row.
          const failure =
            item === undefined
              ? "the item is gone"
              : yield* prepareChase(orgId, item, dueAt, clock);
          if (failure !== null) yield* ask([failure]);
          else {
            yield* setState("chased");
            yield* inbox.markConsumed(orgId, [fire.fireId]);
            return true;
          }
        }
        yield* inbox.markConsumed(orgId, [fire.fireId]);
        return false;
      }),
    );
  });

  // Best effort: the owner hears about a deferral Kin gave up on.
  const noticeFailure = Effect.fn("KinDeferralFlow.noticeFailure")(function* (
    orgId: KinOrgId,
    fire: KinTriggerFired,
    itemId: KinMemoryItemId,
    clock: TextClock,
  ) {
    const run = yield* readRun(orgId, itemId);
    if (run === undefined || !["start", "ask", "chase"].includes(run.onDue)) return;
    const chatId = yield* cardChat(orgId, undefined);
    if (chatId === null) return;
    const title = (yield* readItem(orgId, itemId))?.title ?? itemId;
    const dueAt = run.dueAt ?? Date.parse(fire.dueAt);
    yield* chat.notice({
      orgId,
      chatId,
      messageId: KinMessageId.make(`deferral-failed:${orgId}:${fire.fireId}`),
      audience: "owner",
      body: `I couldn't handle the deferral ${title} due ${ownerDateTime(dueAt, clock)}.`,
    });
  });

  /**
   * Decision cards drawn before taps bound to their item (no fingerprint): drawn again from the
   * committed item with a new revision, so their taps work and an old revision gains none.
   */
  const redrawUnbound = Effect.fn("KinDeferralFlow.redrawUnbound")(function* (
    orgId: KinOrgId,
    now: number,
    clock: TextClock,
  ) {
    const rows = yield* sql<{ itemId: string }>`SELECT item_id AS "itemId" FROM kin_deferral_runs
      WHERE org_id = ${orgId} AND state = 'asked'
        AND json_extract(snapshot_json, '$.drawn') IS NULL ORDER BY item_id`;
    for (const row of rows) {
      const itemId = KinMemoryItemId.make(row.itemId);
      const committed = yield* readCommitted(orgId, itemId);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const run = yield* readRun(orgId, itemId);
          if (run === undefined || run.dueAt === null) return;
          const snapshot = yield* decodeSnapshot(run.snapshot);
          if (snapshot.drawn !== undefined || run.state !== "asked") return;
          yield* redraw({
            orgId,
            itemId,
            run: {
              state: run.state,
              dueAt: run.dueAt,
              onDue: yield* decodeOnDue(run.onDue),
              snapshot,
            },
            item: committed,
            why: [],
            clock,
            now,
          });
        }),
      );
    }
  });

  const drain = Effect.fn("KinDeferralFlow.drain")(
    function* (orgId: KinOrgId) {
      const now = yield* Clock.currentTimeMillis;
      let chased = false;
      // The only pings sweeper: chases and their day-two escalations deliver from here.
      const sweep = Effect.suspend(() => {
        const last = sweptAt.get(orgId);
        if (!chased && last !== undefined && now - last < SWEEP_EVERY_MS) return Effect.void;
        sweptAt.set(orgId, now);
        return pings.sweep(orgId).pipe(
          Effect.catch((cause) => Effect.logWarning("Kin pings sweep failed", { orgId, cause })),
          // Lines held through someone's quiet hours post once those end.
          Effect.andThen(
            deliverHeld(orgId, chat, push).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.catch((cause) =>
                Effect.logWarning("Kin held lines not delivered", { orgId, cause }),
              ),
            ),
          ),
          Effect.andThen(
            chat
              .sweepAsks(orgId, now)
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Kin asks not settled", { orgId, cause }),
                ),
              ),
          ),
          // Open questions whose day came: a default taken, or raised once more, once each.
          Effect.andThen(
            settleDue(orgId, now, { chat, queue, records: Option.getOrUndefined(records) }).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.catch((cause) =>
                Effect.logWarning("Kin open questions not settled", { orgId, cause }),
              ),
            ),
          ),
        );
      });
      yield* Effect.gen(function* () {
        const clock = {
          zone: yield* cache.ownerTimeZone(orgId),
          locale: yield* textLocale(orgId).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
        };
        yield* redrawUnbound(orgId, now, clock).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Kin couldn't redraw an older deferral card", { orgId, cause }),
          ),
        );
        const orgRetries = retries.get(orgId) ?? new Map();
        retries.set(orgId, orgRetries);
        const unseenRetries = new Set(orgRetries.keys());
        let remaining = 100;
        let after: KinTriggerFireId | undefined;
        while (remaining > 0) {
          const limit = remaining;
          const fires = yield* inbox.listPending(
            orgId,
            limit,
            "decision_deferral",
            undefined,
            after,
          );
          // Catch-up fires share received_at; handle them by due time.
          for (const fire of fires.toSorted(
            (a, b) =>
              Date.parse(a.dueAt) - Date.parse(b.dueAt) ||
              (a.fireId < b.fireId ? -1 : a.fireId > b.fireId ? 1 : 0),
          )) {
            unseenRetries.delete(fire.fireId);
            remaining--;
            if (fire.payload.kind !== "time" || fire.payload.subject.type !== "deferral") continue;
            const { itemId, phase } = fire.payload.subject;
            const retry = orgRetries.get(fire.fireId);
            const giveUp = now - Date.parse(fire.dueAt) > GIVE_UP_MS;
            if (retry !== undefined && now < retry.notBefore && !giveUp) continue;
            const result = yield* process(orgId, fire, itemId, phase, now, clock).pipe(
              Effect.tap((put) =>
                Effect.sync(() => {
                  orgRetries.delete(fire.fireId);
                  if (put === true) chased = true;
                }),
              ),
              Effect.mapError((cause) =>
                isSqlError(cause) ? toPersistenceSqlError("KinDeferralFlow.drain")(cause) : cause,
              ),
              Effect.catch((cause) =>
                Effect.gen(function* () {
                  const consume = isPermanent(cause) || giveUp;
                  const failures = (retry?.failures ?? 0) + 1;
                  yield* (consume || failures === 1 ? Effect.logWarning : Effect.logDebug)(
                    "Avalon Flow deferral fire processing failed",
                    {
                      orgId,
                      fireId: fire.fireId,
                      cause,
                      failures,
                      disposition: consume ? "consumed" : "retry",
                    },
                  );
                  if (!consume) {
                    const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (failures - 1));
                    orgRetries.set(fire.fireId, { notBefore: now + delay, failures });
                    return;
                  }
                  orgRetries.delete(fire.fireId);
                  yield* noticeFailure(orgId, fire, itemId, clock).pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("Kin deferral failure notice failed", {
                        orgId,
                        fireId: fire.fireId,
                        cause,
                      }),
                    ),
                  );
                  yield* inbox.markConsumed(orgId, [fire.fireId]);
                }),
              ),
            );
            if (result === "section_off" || result === "reminder") remaining++;
          }
          if (fires.length < limit) {
            for (const fireId of unseenRetries) orgRetries.delete(fireId);
            break;
          }
          after = fires.at(-1)?.fireId;
        }
      }).pipe(Effect.ensuring(sweep));
    },
    (effect, orgId) =>
      effect.pipe(Effect.mapError((cause) => new KinDeferralFlowError({ orgId, cause }))),
  );

  yield* ticks.register(
    "kin-deferrals",
    Effect.gen(function* () {
      // Scheduler maintenance scans organizations; each drain is org-scoped.
      const orgs = yield* sql<{ orgId: string }>`SELECT org_id AS "orgId" FROM kin_orgs
        ORDER BY org_id`;
      for (const { orgId } of orgs)
        yield* drain(KinOrgId.make(orgId)).pipe(
          Effect.catch((cause) => Effect.logWarning("Kin deferral tick failed", { orgId, cause })),
        );
    }).pipe(Effect.catch((cause) => Effect.logWarning("Kin deferral scan failed", { cause }))),
  );
  return KinDeferralFlow.of({ drain });
});

export const layer = Layer.effect(KinDeferralFlow, make).pipe(
  Layer.provide(Pings.layer),
  Layer.provide(MemoryCache.layer),
);
