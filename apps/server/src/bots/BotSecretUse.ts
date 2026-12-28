/**
 * The other half of bound secret requests: a bot using the credentials its owner saved. Only a
 * turn its owner started in T3 Code (or the owner's routine) gets them, as environment variables in
 * the bot's own process; nothing here puts a value in a prompt, a message or a log. Every value
 * ever loaded is also replaced by `[secret:NAME]` in what the bot's sessions send back to T3.
 */
import { BOT_T3_CHANNEL, BotError, type BotAsker } from "@t3tools/contracts/bots";
import { type BotId, type MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { botCredentialName, OWNER_PERSON_ID, StoredBotCredential } from "./BotSecretRequests.ts";
import { BOT_PROACTIVE_CHANNEL } from "./BotThreads.ts";
import { botSecretNameRefusal, type BotSecretValue } from "./botSecretEnvironment.ts";
import { rememberBotSecrets } from "./botSecretRedaction.ts";

const decodeStored = Schema.decodeUnknownOption(StoredBotCredential);

/** A saved secret as the bot may see it: never its value. */
export interface BotSecretName {
  readonly keyName: string;
  readonly approvedHost: string;
  readonly savedAt: string;
}

export interface BotTurnSecrets {
  readonly names: ReadonlyArray<BotSecretName>;
  /** Changes whenever the set, a value or the bot's access does: a process holding older ones is replaced. */
  readonly revision: string;
}

export class BotSecretUse extends Context.Service<
  BotSecretUse,
  {
    /**
     * Before a bot thread's turn: the secrets it may use, or undefined. Only a turn of the bot's
     * owner in T3 Code (a routine included) of an enabled bot gets any; every other turn drops what
     * the thread held. Records one `used` audit row per secret and turn.
     */
    readonly prepareTurn: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly botId: BotId;
      readonly asker: BotAsker;
    }) => Effect.Effect<BotTurnSecrets | undefined, BotError>;
    /** Drops what the thread held, for a turn that gets no secrets. */
    readonly release: (threadId: ThreadId) => Effect.Effect<void>;
    /** The values the thread's current turn holds, for its process environment only. */
    readonly turnSecrets: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<BotSecretValue>>;
    /** The bot's saved secrets: names, hosts and when they were saved. */
    readonly saved: (botId: BotId) => Effect.Effect<ReadonlyArray<BotSecretName>, BotError>;
    /**
     * Ends the bot's access: what its threads hold is dropped and its next turn opens a new
     * process. `removeStored` also deletes the saved values, for a deleted bot.
     */
    readonly forget: (
      botId: BotId,
      options?: { readonly removeStored?: boolean },
    ) => Effect.Effect<void>;
  }
>()("t3/bots/BotSecretUse") {}

/** Only this host's owner, in T3 Code's own UI or their routines, holds a bot's secrets. */
const isSecretOwnerTurn = (asker: Pick<BotAsker, "channel" | "id">) =>
  asker.channel === BOT_T3_CHANNEL && asker.id === OWNER_PERSON_ID;

/** Drivers whose adapter puts a bot's secrets in its process environment. */
export const BOT_SECRET_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent"]);

const failed = (message: string, botId: BotId) => (cause: unknown) =>
  new BotError({ reason: "failed", message, botId, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* ServerSecretStore.ServerSecretStore;
  // Salts the revision, which covers the values so a re-answer always shows, without a bare hash of one.
  const revisionSalt = yield* (yield* SecureRandom.SecureRandom).uuidV4();

  const held = new Map<ThreadId, { readonly botId: BotId; readonly secrets: BotSecretValue[] }>();
  const generations = new Map<BotId, number>();

  const savedRows = (botId: BotId) =>
    sql<{
      readonly key_name: string;
      readonly approved_host: string;
      readonly answered_at: string;
    }>`
      SELECT key_name, approved_host, answered_at FROM bot_secret_request
      WHERE bot_id = ${botId} AND state = 'fulfilled' AND answered_at IS NOT NULL
      ORDER BY answered_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => {
        const newest = new Map<string, BotSecretName>();
        for (const row of rows) {
          if (newest.has(row.key_name)) continue;
          newest.set(row.key_name, {
            keyName: row.key_name,
            approvedHost: row.approved_host,
            savedAt: row.answered_at,
          });
        }
        return [...newest.values()].toSorted((left, right) =>
          left.keyName.localeCompare(right.keyName),
        );
      }),
      Effect.mapError(failed("Could not read the bot's secrets.", botId)),
    );

  const load = Effect.fnUntraced(function* (botId: BotId) {
    const loaded: BotSecretValue[] = [];
    for (const name of yield* savedRows(botId)) {
      if (botSecretNameRefusal(name.keyName) !== undefined) continue;
      const bytes = yield* store
        .get(botCredentialName(botId, name.keyName))
        .pipe(Effect.mapError(failed("Could not read the bot's secrets.", botId)));
      if (Option.isNone(bytes)) continue;
      const stored = decodeStored(new TextDecoder().decode(bytes.value));
      if (Option.isNone(stored) || stored.value.keyName !== name.keyName) continue;
      loaded.push({
        keyName: name.keyName,
        approvedHost: stored.value.approvedHost,
        value: stored.value.value,
        savedAt: stored.value.savedAt,
      });
    }
    return loaded;
  });

  const prepareTurn: BotSecretUse["Service"]["prepareTurn"] = Effect.fn("BotSecretUse.prepareTurn")(
    function* ({ threadId, messageId, botId, asker }) {
      held.delete(threadId);
      if (!isSecretOwnerTurn(asker)) return undefined;
      // As for the owner's gateway credentials: only the owner's private conversations, never one
      // shared with a guest or over Team Relay, whatever the asker recorded for the message.
      const context = yield* sql<{
        readonly channel: string | null;
        readonly guest_share_id: string | null;
        readonly team_relay_shared: number;
      }>`
        SELECT
          (SELECT channel FROM bot_conversation WHERE thread_id = ${threadId}) AS channel,
          (SELECT CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.guestShare.id')
          END FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}) AS guest_share_id,
          EXISTS (SELECT 1 FROM team_relay_bot_share WHERE thread_id = ${threadId}) AS team_relay_shared
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0]),
        Effect.mapError(failed("Could not read the bot's conversation.", botId)),
      );
      if (
        (context?.channel !== BOT_T3_CHANNEL && context?.channel !== BOT_PROACTIVE_CHANNEL) ||
        (context.guest_share_id ?? null) !== null ||
        context.team_relay_shared !== 0
      ) {
        return undefined;
      }
      const bots = yield* sql<{ readonly enabled: number }>`
        SELECT enabled FROM bot WHERE bot_id = ${botId}
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed("Could not read the bot.", botId)));
      if (bots[0]?.enabled !== 1) return undefined;
      const secrets = yield* load(botId);
      if (secrets.length === 0) return undefined;
      rememberBotSecrets(secrets);
      held.set(threadId, { botId, secrets });
      const at = DateTime.formatIso(yield* DateTime.now);
      for (const secret of secrets) {
        yield* sql`
          INSERT OR IGNORE INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
          VALUES (${at}, ${botId}, ${asker.id}, ${asker.channel}, 'admin',
            ${`secret:${secret.keyName}`}, 'used', ${`${messageId}:${secret.keyName}:used`})
        `.pipe(Effect.mapError(failed("Could not record the bot's use of a secret.", botId)));
      }
      const names = secrets.map(({ keyName, approvedHost, savedAt }) => ({
        keyName,
        approvedHost,
        savedAt,
      }));
      const revision = bytesToHex(
        sha256(
          new TextEncoder().encode(
            [
              revisionSalt,
              String(generations.get(botId) ?? 0),
              ...secrets.flatMap((secret) => [
                secret.keyName,
                secret.approvedHost,
                secret.savedAt,
                secret.value,
              ]),
            ].join("\u0000"),
          ),
        ),
      ).slice(0, 32);
      return { names, revision };
    },
  );

  const release: BotSecretUse["Service"]["release"] = (threadId) =>
    Effect.sync(() => {
      held.delete(threadId);
    });

  const turnSecrets: BotSecretUse["Service"]["turnSecrets"] = (threadId) =>
    Effect.sync(() => held.get(threadId)?.secrets ?? []);

  const forget: BotSecretUse["Service"]["forget"] = Effect.fn("BotSecretUse.forget")(
    function* (botId, options) {
      generations.set(botId, (generations.get(botId) ?? 0) + 1);
      for (const [threadId, entry] of held) {
        if (entry.botId === botId) held.delete(threadId);
      }
      if (options?.removeStored !== true) return;
      const keys = yield* sql<{ readonly key_name: string }>`
        SELECT DISTINCT key_name FROM bot_secret_request WHERE bot_id = ${botId}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      for (const { key_name } of keys) {
        yield* store
          .remove(botCredentialName(botId, key_name))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("bots.secret-use.remove-failed", { botId, cause }),
            ),
          );
      }
    },
  );

  return BotSecretUse.of({
    prepareTurn,
    release,
    turnSecrets,
    saved: savedRows,
    forget,
  });
});

export const layer = Layer.effect(BotSecretUse, make);
