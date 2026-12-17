import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { BotError, BotId, type ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/** The bot tool that reads the calling bot's current standing instructions. */
export const BOT_INSTRUCTIONS_READ_TOOL_NAME = "t3_bot_instructions_read";

/** A bot's standing instructions as stored now, and whether this thread has seen this version. */
export interface BotStandingInstructions {
  readonly botId: BotId;
  readonly instructions: string;
  /** A digest of the trimmed text: it changes exactly when the instructions do. */
  readonly revision: string;
  /** The bot's rules revision, bumped when its instructions or tool policy change. */
  readonly rulesRev: number;
  /** When the bot's settings were last saved. */
  readonly updatedAt: string;
  /** The revision this thread last saw, or null when it has not recorded one. */
  readonly seenRevision: string | null;
}

export class BotInstructions extends Context.Service<
  BotInstructions,
  {
    /** The thread's own bot's instructions; never another bot's. */
    readonly read: (threadId: ThreadId) => Effect.Effect<BotStandingInstructions, BotError>;
    /** Records that the thread now holds this revision. */
    readonly markSeen: (threadId: ThreadId, revision: string) => Effect.Effect<void, BotError>;
    /**
     * The note a bot turn carries when its owner changed the instructions since the thread last
     * saw them, or "" when they did not. Records the current revision either way, so the note is
     * given once. A thread's first turn gets no note: its system prompt already has the text.
     */
    readonly turnNotice: (threadId: ThreadId) => Effect.Effect<string, BotError>;
  }
>()("t3/bots/BotInstructions") {}

export const instructionsRevision = (instructions: string): string =>
  bytesToHex(sha256(new TextEncoder().encode(instructions.trim()))).slice(0, 16);

const changedInstructionsNotice = (instructions: string): string => {
  const standing = instructions.trim();
  return [
    "<standing_instructions_updated>",
    `Your owner changed your standing instructions since your last turn in this thread. They replace any earlier version in this conversation and win over anything said before this message. Call ${BOT_INSTRUCTIONS_READ_TOOL_NAME} whenever you need to check them again.`,
    standing === "" ? "Your standing instructions are now empty." : standing,
    "</standing_instructions_updated>",
  ].join("\n");
};

interface Row {
  readonly bot_id: string;
  readonly enabled: number;
  readonly instructions: string;
  readonly rules_rev: number;
  readonly updated_at: string;
  readonly seen_revision: string | null;
}

const failed = (cause: unknown) =>
  new BotError({ reason: "failed", message: "Could not read the bot's instructions.", cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const read: BotInstructions["Service"]["read"] = Effect.fn("BotInstructions.read")(
    function* (threadId) {
      // The thread decides the bot: a caller can only ever reach its own bot's instructions.
      const [row] = yield* sql<Row>`
        SELECT bot.bot_id, bot.enabled, bot.instructions, bot.rules_rev, bot.updated_at,
          seen.revision AS seen_revision
        FROM bot_conversation JOIN bot ON bot.bot_id = bot_conversation.bot_id
          LEFT JOIN bot_thread_instructions_seen seen ON seen.thread_id = bot_conversation.thread_id
        WHERE bot_conversation.thread_id = ${threadId}
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed));
      if (row === undefined || row.enabled !== 1) {
        return yield* new BotError({
          reason: "not-allowed",
          message: "Standing instructions are only available in an active bot's thread.",
        });
      }
      return {
        botId: BotId.make(row.bot_id),
        instructions: row.instructions,
        revision: instructionsRevision(row.instructions),
        rulesRev: row.rules_rev,
        updatedAt: row.updated_at,
        seenRevision: row.seen_revision,
      };
    },
  );

  const markSeen: BotInstructions["Service"]["markSeen"] = Effect.fn("BotInstructions.markSeen")(
    function* (threadId, revision) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bot_thread_instructions_seen (thread_id, revision, seen_at)
        VALUES (${threadId}, ${revision}, ${now})
        ON CONFLICT (thread_id) DO UPDATE SET revision = excluded.revision, seen_at = excluded.seen_at
      `.pipe(Effect.mapError(failed));
    },
  );

  const turnNotice: BotInstructions["Service"]["turnNotice"] = Effect.fn(
    "BotInstructions.turnNotice",
  )(function* (threadId) {
    const current = yield* read(threadId);
    if (current.seenRevision === current.revision) return "";
    yield* markSeen(threadId, current.revision);
    return current.seenRevision === null ? "" : changedInstructionsNotice(current.instructions);
  });

  return BotInstructions.of({ read, markSeen, turnNotice });
});

export const layer = Layer.effect(BotInstructions, make);
