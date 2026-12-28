/**
 * Write windows on team bots. Everyone but a team bot's owner is asked before each write; an
 * operator's Yes may also open a window, during which that operator's further writes on that bot
 * run without asking. A window belongs to one (bot, operator) pair, is capped by the owner's
 * `maxWriteWindow`, and lives only in memory: a restart ends every window, so asking comes back.
 */
import {
  BOT_WRITE_WINDOW_CHOICES,
  type BotAsker,
  type BotMaxWriteWindow,
  type BotWriteGrant,
  type BotWriteWindowChoice,
  DEFAULT_BOT_MAX_WRITE_WINDOW,
} from "@t3tools/contracts/bots";
import { type BotId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

const rank = (choice: BotWriteWindowChoice) => BOT_WRITE_WINDOW_CHOICES.indexOf(choice);

const FIXED_MILLIS: Partial<Record<BotWriteWindowChoice, number>> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
};

/** The choices an operator's approval offers under the owner's cap, `once` first. */
export const offeredWriteWindows = (
  max: BotMaxWriteWindow | undefined,
): ReadonlyArray<BotWriteWindowChoice> =>
  BOT_WRITE_WINDOW_CHOICES.filter(
    (choice) => rank(choice) <= rank(max ?? DEFAULT_BOT_MAX_WRITE_WINDOW),
  );

/** When a window chosen at `nowMillis` ends; `end-of-day` is the next midnight on this host. */
const writeWindowEnd = (choice: BotWriteWindowChoice, nowMillis: number) => {
  const fixed = FIXED_MILLIS[choice];
  if (fixed !== undefined) return nowMillis + fixed;
  if (choice !== "end-of-day") return nowMillis;
  return DateTime.makeZonedUnsafe(nowMillis, { timeZone: DateTime.zoneMakeLocal() }).pipe(
    DateTime.startOf("day"),
    DateTime.add({ days: 1 }),
    DateTime.toEpochMillis,
  );
};

export const writeWindowAskerKey = (asker: Pick<BotAsker, "channel" | "id">) =>
  `${asker.channel}:${asker.id}`;

/** An open window, with what the server needs beyond what the owner sees. */
export interface OpenWriteGrant extends BotWriteGrant {
  readonly askerKey: string;
  readonly asker: BotAsker;
  /** The bot thread whose approval opened it; its conversation hears when the window ends. */
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly expiresAtMillis: number;
}

/** Why a window ended before it ran out. */
export type WriteWindowEndReason =
  | "ended-by-holder"
  | "revoked-by-owner"
  | "no-longer-operator"
  | "bot-disabled"
  | "bot-deleted";

/** Records a write a window let run; a window covers nothing when this fails or is missing. */
export type WriteWindowAuditor = (use: {
  readonly grant: OpenWriteGrant;
  /** The bot thread the write runs in, which may not be the one that opened the window. */
  readonly threadId: ThreadId;
  readonly toolName: string;
  readonly toolUseId: string;
}) => Effect.Effect<void>;

export class BotWriteWindows extends Context.Service<
  BotWriteWindows,
  {
    /**
     * Opens a window for an answer that already passed the operator and cap checks. One answer
     * opens at most one window, so a repeated answer never stretches it; `once` opens none.
     */
    readonly open: (input: {
      readonly botId: BotId;
      readonly asker: BotAsker;
      readonly choice: BotWriteWindowChoice;
      readonly threadId: ThreadId;
      readonly requestId: string;
    }) => Effect.Effect<OpenWriteGrant | undefined>;
    /** The window covering this asker's writes on this bot right now, if any. */
    readonly covering: (
      botId: BotId,
      askerKey: string,
    ) => Effect.Effect<OpenWriteGrant | undefined>;
    /**
     * Whether a window lets this call run without asking. Only true once the use is audited, so
     * every write a window lets through is on record with the window and the person.
     */
    readonly coversCall: (input: {
      readonly botId: BotId;
      readonly threadId: ThreadId;
      readonly askerKey: string;
      readonly toolName: string;
      readonly toolUseId: string;
    }) => Effect.Effect<boolean>;
    readonly list: (botId: BotId) => Effect.Effect<ReadonlyArray<OpenWriteGrant>>;
    /** Ends every open window on the bot that `which` picks, and returns them. */
    readonly end: (
      botId: BotId,
      which: (grant: OpenWriteGrant) => boolean,
    ) => Effect.Effect<ReadonlyArray<OpenWriteGrant>>;
    readonly setAuditor: (auditor: WriteWindowAuditor) => Effect.Effect<void>;
  }
>()("t3/bots/BotWriteWindows") {}

export const make = Effect.gen(function* () {
  const grants = yield* Ref.make<ReadonlyArray<OpenWriteGrant>>([]);
  /** Approvals that already opened a window, so a redelivered answer can't open another. */
  const usedRequests = yield* Ref.make<ReadonlySet<string>>(new Set());
  const auditor = yield* Ref.make<WriteWindowAuditor | null>(null);

  const nowMillis = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  const live = Effect.fnUntraced(function* () {
    const now = yield* nowMillis;
    return yield* Ref.updateAndGet(grants, (current) =>
      current.filter((grant) => grant.expiresAtMillis > now),
    );
  });

  const open: BotWriteWindows["Service"]["open"] = Effect.fnUntraced(function* (input) {
    if (input.choice === "once") return undefined;
    const requestKey = `${input.botId}\n${input.requestId}`;
    const first = yield* Ref.modify(usedRequests, (used) =>
      used.has(requestKey) ? [false, used] : [true, new Set(used).add(requestKey)],
    );
    if (!first) return undefined;
    const now = yield* nowMillis;
    const expiresAtMillis = writeWindowEnd(input.choice, now);
    const askerKey = writeWindowAskerKey(input.asker);
    const grant: OpenWriteGrant = {
      id: `ww_${bytesToHex(randomBytes(8))}`,
      botId: input.botId,
      personId: input.asker.id,
      displayName: input.asker.displayName,
      choice: input.choice,
      grantedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMillis)),
      askerKey,
      asker: input.asker,
      threadId: input.threadId,
      requestId: input.requestId,
      expiresAtMillis,
    };
    // A new window replaces this operator's earlier one on the bot.
    yield* Ref.update(grants, (current) => [
      ...current.filter((other) => other.botId !== input.botId || other.askerKey !== askerKey),
      grant,
    ]);
    return grant;
  });

  const covering: BotWriteWindows["Service"]["covering"] = Effect.fnUntraced(
    function* (botId, askerKey) {
      return (yield* live()).find((grant) => grant.botId === botId && grant.askerKey === askerKey);
    },
  );

  const coversCall: BotWriteWindows["Service"]["coversCall"] = Effect.fnUntraced(function* (input) {
    const grant = yield* covering(input.botId, input.askerKey);
    const record = yield* Ref.get(auditor);
    if (grant === undefined || record === null) return false;
    return yield* record({
      grant,
      threadId: input.threadId,
      toolName: input.toolName,
      toolUseId: input.toolUseId,
    }).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("auditing a write window's write failed; asking instead", {
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
  });

  const list: BotWriteWindows["Service"]["list"] = Effect.fnUntraced(function* (botId) {
    return (yield* live()).filter((grant) => grant.botId === botId);
  });

  const end: BotWriteWindows["Service"]["end"] = Effect.fnUntraced(function* (botId, which) {
    yield* live();
    return yield* Ref.modify(grants, (current) => {
      const ended = current.filter((grant) => grant.botId === botId && which(grant));
      return [ended, current.filter((grant) => !ended.includes(grant))];
    });
  });

  return BotWriteWindows.of({
    open,
    covering,
    coversCall,
    list,
    end,
    setAuditor: Effect.fn("BotWriteWindows.setAuditor")(function* (next) {
      yield* Ref.set(auditor, next);
    }),
  });
});

export const layer = Layer.effect(BotWriteWindows, make);
