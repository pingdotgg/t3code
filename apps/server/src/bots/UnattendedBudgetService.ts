// Per-bot rolling budgets for unattended work: a 24h run history plus the keys
// of runs still in flight, persisted one file per bot. Only measurable limits
// are tracked here; no provider cost data is ever fabricated.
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
  readonly checkBudget: (input: {
    readonly botId: BotId;
    readonly profile: UnattendedWorkProfile;
    readonly nowMs: number;
    readonly providerReportsCost: boolean;
  }) => Effect.Effect<UnattendedBudgetVerdict, BotError>;
  readonly recordRunStarted: (input: {
    readonly botId: BotId;
    readonly runKey: string;
    readonly nowMs: number;
  }) => Effect.Effect<void, BotError>;
  readonly recordRunFinished: (input: {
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

    const load = Effect.fnUntraced(function* (botId: BotId) {
      const found = yield* store.find(botId);
      return found ?? EMPTY(botId);
    });

    return UnattendedBudgetService.of({
      checkBudget: Effect.fn("UnattendedBudgetService.checkBudget")(function* (input) {
        const entry = yield* load(input.botId);
        // A slot expires after the run's own duration budget, so a crashed run
        // blocks concurrency for at most maxDurationMinutes, never forever.
        const durationMs = input.profile.maxDurationMinutes * 60_000;
        const activeRunCount = activeRunsOf(entry).filter(
          (run) => input.nowMs - run.startedAtMs < durationMs,
        ).length;
        return evaluateUnattendedBudget({
          profile: input.profile,
          recentRunTimestampsMs: entry.runTimestampsMs,
          activeRunCount,
          nowMs: input.nowMs,
          providerReportsCost: input.providerReportsCost,
        });
      }),

      recordRunStarted: Effect.fn("UnattendedBudgetService.recordRunStarted")(function* (input) {
        const entry = yield* load(input.botId);
        const windowStart = input.nowMs - UNATTENDED_ROLLING_WINDOW_MS;
        const runTimestampsMs = [
          ...entry.runTimestampsMs.filter((timestamp) => timestamp >= windowStart),
          input.nowMs,
        ].slice(-MAX_TIMESTAMPS);
        const current = activeRunsOf(entry);
        const activeRuns = current.some((run) => run.runKey === input.runKey)
          ? [...current]
          : [...current, { runKey: input.runKey, startedAtMs: input.nowMs }];
        const { activeRunKeys: _legacy, ...rest } = entry;
        yield* store.write({ ...rest, runTimestampsMs, activeRuns });
      }),

      recordRunFinished: Effect.fn("UnattendedBudgetService.recordRunFinished")(function* (input) {
        const entry = yield* load(input.botId);
        const current = activeRunsOf(entry);
        if (!current.some((run) => run.runKey === input.runKey)) return;
        const { activeRunKeys: _legacy, ...rest } = entry;
        yield* store.write({
          ...rest,
          activeRuns: current.filter((run) => run.runKey !== input.runKey),
        });
      }),
    });
  }),
);
