// Per-bot rolling budgets for unattended work, one file per bot. Admission is
// atomic inside one critical section and the timestamp is written at admission
// time: a crash never loses the accounting, a never-dispatched run is refunded
// exactly. A corrupt ledger fails closed instead of resetting the budget.
import {
  BotError,
  BotId,
  evaluateUnattendedBudget,
  type UnattendedBudgetVerdict,
  UNATTENDED_ROLLING_WINDOW_MS,
  type UnattendedWorkProfile,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as CollectionStore from "./collectionStore.ts";

const MAX_TIMESTAMPS = 500;

const ActiveRun = Schema.Struct({ runKey: Schema.String, startedAtMs: Schema.Number });

const BudgetLedgerEntry = Schema.Struct({
  id: BotId,
  runTimestampsMs: Schema.Array(Schema.Number),
  activeRuns: Schema.Array(ActiveRun).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([] as ReadonlyArray<ActiveRun>)),
  ),
  /** Legacy slot list without start times, written before slots carried one. */
  activeRunKeys: Schema.optional(Schema.Array(Schema.String)),
});
type BudgetLedgerEntry = typeof BudgetLedgerEntry.Type;

const decodeEntry = Schema.decodeUnknownEffect(BudgetLedgerEntry);
const decodeBotId = Schema.decodeUnknownOption(BotId);

export interface UnattendedBudgetServiceShape {
  /** Read-only budget evaluation for display and the blocked-reason path. */
  readonly checkBudget: (input: {
    readonly botId: BotId;
    readonly profile: UnattendedWorkProfile;
    readonly nowMs: number;
    readonly providerReportsCost: boolean;
  }) => Effect.Effect<UnattendedBudgetVerdict, BotError>;
  /** Atomic check-and-record: an allowed verdict means the timestamp and slot
   * are already persisted; a denial writes nothing. Re-entering a held runKey is a no-op success.
   */
  readonly tryAcquireRunSlot: (input: {
    readonly botId: BotId;
    readonly profile: UnattendedWorkProfile;
    readonly runKey: string;
    readonly nowMs: number;
    readonly providerReportsCost: boolean;
  }) => Effect.Effect<UnattendedBudgetVerdict, BotError>;
  /** Releases the concurrency slot; the run still counts toward the window. */
  readonly recordRunFinished: (input: {
    readonly botId: BotId;
    readonly runKey: string;
  }) => Effect.Effect<void, BotError>;
  /**
   * Releases the concurrency slot AND refunds the rolling-window timestamp.
   * Only for occurrences that were admitted but never actually dispatched.
   */
  readonly recordRunAbandoned: (input: {
    readonly botId: BotId;
    readonly runKey: string;
  }) => Effect.Effect<void, BotError>;
}

export class UnattendedBudgetService extends Context.Service<
  UnattendedBudgetService,
  UnattendedBudgetServiceShape
>()("simplycode/bots/UnattendedBudgetService") {}

const EMPTY = (botId: BotId): BudgetLedgerEntry => ({
  id: botId,
  runTimestampsMs: [],
  activeRuns: [],
});

type AcquireInput = Parameters<UnattendedBudgetServiceShape["tryAcquireRunSlot"]>[0];
type RunKeyInput = Parameters<UnattendedBudgetServiceShape["recordRunFinished"]>[0];

type ActiveRun = typeof ActiveRun.Type;

/**
 * Legacy entries carry slot keys without a start time; read them as long
 * expired (startedAtMs 0) so a crash age can never deadlock the bot.
 */
const activeRunsOf = (entry: BudgetLedgerEntry): ReadonlyArray<ActiveRun> => [
  ...entry.activeRuns,
  ...(entry.activeRunKeys ?? []).map((runKey) => ({ runKey, startedAtMs: 0 })),
];

export const layer = Layer.effect(
  UnattendedBudgetService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const store = yield* CollectionStore.makeCollectionStore({
      directory: path.join(config.baseDir, "unattended-budgets"),
      kind: "budget ledger",
      decode: decodeEntry,
      decodeId: (value) => {
        const decoded = decodeBotId(value);
        return decoded._tag === "Some" ? decoded.value : undefined;
      },
    });
    // One service-wide permit serializes every check-and-record. Contention is
    // nil (budget operations are microseconds of file IO), and the critical
    // sections are already keyed per bot, so per-bot mutexes would buy nothing.
    const mutex = yield* Semaphore.make(1);

    /**
     * Fail closed: a ledger file that cannot be decoded means the bot's real
     * budget state is unknown, and treating it as empty would silently reset
     * every limit. Surface the corruption instead of granting a fresh budget.
     */
    const load = Effect.fnUntraced(function* (botId: BotId) {
      const errors = yield* store.loadErrors();
      const corrupt = errors.find((error) => error.folder === `${botId}.json`);
      if (corrupt !== undefined) {
        return yield* new BotError({
          message: `The unattended budget ledger for this bot could not be read (${corrupt.message}) Fix or remove unattended-budgets/${botId}.json in the server data directory before this bot runs again.`,
        });
      }
      const found = yield* store.find(botId);
      return found ?? EMPTY(botId);
    });

    /** Slots whose age passed the run's own duration budget are crash leftovers. */
    const liveRuns = (
      entry: BudgetLedgerEntry,
      maxDurationMinutes: number,
      nowMs: number,
    ): ReadonlyArray<ActiveRun> => {
      const durationMs = maxDurationMinutes * 60_000;
      return activeRunsOf(entry).filter((run) => nowMs - run.startedAtMs < durationMs);
    };

    return UnattendedBudgetService.of({
      checkBudget: Effect.fn("UnattendedBudgetService.checkBudget")(function* (input) {
        const entry = yield* load(input.botId);
        return evaluateUnattendedBudget({
          profile: input.profile,
          recentRunTimestampsMs: entry.runTimestampsMs,
          activeRunCount: liveRuns(entry, input.profile.maxDurationMinutes, input.nowMs).length,
          nowMs: input.nowMs,
          providerReportsCost: input.providerReportsCost,
        });
      }),

      tryAcquireRunSlot: Effect.fn("UnattendedBudgetService.tryAcquireRunSlot")(
        (input: AcquireInput) =>
          mutex.withPermits(1)(
            Effect.gen(function* () {
              const entry = yield* load(input.botId);
              const live = liveRuns(entry, input.profile.maxDurationMinutes, input.nowMs);
              const verdict = evaluateUnattendedBudget({
                profile: input.profile,
                recentRunTimestampsMs: entry.runTimestampsMs,
                activeRunCount: live.length,
                nowMs: input.nowMs,
                providerReportsCost: input.providerReportsCost,
              });
              // A re-admission of an in-flight occurrence (retried dispatch)
              // succeeds without recording again, even if the budget has since
              // filled: the run was already counted when first admitted.
              if (live.some((run) => run.runKey === input.runKey)) {
                return { ...verdict, allowed: true };
              }
              if (!verdict.allowed) return verdict;
              const windowStart = input.nowMs - UNATTENDED_ROLLING_WINDOW_MS;
              const runTimestampsMs = [
                ...entry.runTimestampsMs.filter((timestamp) => timestamp >= windowStart),
                input.nowMs,
              ].slice(-MAX_TIMESTAMPS);
              const { activeRunKeys: _legacy, ...rest } = entry;
              // Writing `live` rather than every stored slot reaps crash
              // leftovers as a backstop; the deadline interrupt is what
              // actually ends overdue runs.
              yield* store.write({
                ...rest,
                runTimestampsMs,
                activeRuns: [...live, { runKey: input.runKey, startedAtMs: input.nowMs }],
              });
              return verdict;
            }),
          ),
      ),

      recordRunFinished: Effect.fn("UnattendedBudgetService.recordRunFinished")(
        (input: RunKeyInput) =>
          mutex.withPermits(1)(
            Effect.gen(function* () {
              const entry = yield* load(input.botId);
              const current = activeRunsOf(entry);
              if (!current.some((run) => run.runKey === input.runKey)) return;
              const { activeRunKeys: _legacy, ...rest } = entry;
              yield* store.write({
                ...rest,
                activeRuns: current.filter((run) => run.runKey !== input.runKey),
              });
            }),
          ),
      ),

      recordRunAbandoned: Effect.fn("UnattendedBudgetService.recordRunAbandoned")(
        (input: RunKeyInput) =>
          mutex.withPermits(1)(
            Effect.gen(function* () {
              const entry = yield* load(input.botId);
              const current = activeRunsOf(entry);
              const slot = current.find((run) => run.runKey === input.runKey);
              if (slot === undefined) return;
              const { activeRunKeys: _legacy, ...rest } = entry;
              // Refund exactly one window timestamp: the one recorded when
              // this slot was admitted. Only timed slots carry a real
              // timestamp; legacy `activeRunKeys` slots refund nothing.
              const timed = entry.activeRuns.find((run) => run.runKey === input.runKey);
              const index =
                timed === undefined ? -1 : rest.runTimestampsMs.indexOf(timed.startedAtMs);
              const runTimestampsMs =
                index === -1
                  ? [...rest.runTimestampsMs]
                  : [
                      ...rest.runTimestampsMs.slice(0, index),
                      ...rest.runTimestampsMs.slice(index + 1),
                    ];
              yield* store.write({
                ...rest,
                runTimestampsMs,
                activeRuns: current.filter((run) => run.runKey !== input.runKey),
              });
            }),
          ),
      ),
    });
  }),
);
