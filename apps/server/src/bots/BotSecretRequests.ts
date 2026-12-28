/**
 * Bound secret requests (GAP-10): the only way a bot gets a credential. The server issues each
 * request, bound to one person, bot, environment, approved host and expiry, and the value comes in
 * only through the app's own secret card, never through chat, where messages are kept forever.
 * The value goes straight to the secret store; nothing here returns it.
 */
import { BotError, type BotAsker, BOT_T3_CHANNEL } from "@t3tools/contracts/bots";
import {
  BotSecretRequestError,
  type BotSecretRequest,
  type BotSecretRequestAnswerInput,
  type BotSecretRequestCancelInput,
  type BotSecretRequestListInput,
  type BotSecretRequestListResult,
  type BotSecretRequestResult,
  type BotSecretRequestState,
} from "@t3tools/contracts/botLifecycle";
import { type BotId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { T3_OWNER_ASKER } from "./BotThreads.ts";
import { botSecretNameRefusal } from "./botSecretEnvironment.ts";

/** How long the owner has to open the card and answer it. */
const SECRET_REQUEST_TTL_MINUTES = 30;

const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Where a bot's credential is kept. Hashed, so two bots or keys never share a name, whatever
 * characters their ids hold.
 */
export const botCredentialName = (botId: BotId, keyName: string) =>
  `bot-credential-${bytesToHex(sha256(new TextEncoder().encode(`${botId}\u0000${keyName}`)))}`;

/** What the store holds: the value with the one host it may be sent to. */
export const StoredBotCredential = Schema.fromJsonString(
  Schema.Struct({
    keyName: Schema.String,
    approvedHost: Schema.String,
    value: Schema.String,
    savedAt: Schema.String,
  }),
);
const encodeStored = Schema.encodeEffect(StoredBotCredential);

export interface BotSecretRequestCreateInput {
  readonly botId: BotId;
  /** The turn that asked; its asker must be one this host can show the card to. */
  readonly asker: BotAsker;
  readonly threadId?: ThreadId;
  readonly keyName: string;
  readonly serviceTitle: string;
  readonly approvedHost: string;
}

export class BotSecretRequests extends Context.Service<
  BotSecretRequests,
  {
    /** Issues a request for the turn's asker. Only the owner, in T3 Code, can answer on this host. */
    readonly create: (
      input: BotSecretRequestCreateInput,
    ) => Effect.Effect<BotSecretRequest, BotError>;
    /** The viewer's requests, pending first; expired ones are marked so as they're read. */
    readonly list: (
      input: BotSecretRequestListInput & { readonly viewerPersonId: string },
    ) => Effect.Effect<BotSecretRequestListResult, BotError>;
    readonly answer: (
      input: BotSecretRequestAnswerInput & { readonly viewerPersonId: string },
    ) => Effect.Effect<BotSecretRequestResult, BotSecretRequestError | BotError>;
    readonly cancel: (
      input: BotSecretRequestCancelInput & { readonly viewerPersonId: string },
    ) => Effect.Effect<BotSecretRequestResult, BotSecretRequestError | BotError>;
  }
>()("t3/bots/BotSecretRequests") {}

/** The person who answers from this host's app: its owner. */
export const OWNER_PERSON_ID = T3_OWNER_ASKER.id;

interface RequestRow {
  readonly request_id: string;
  readonly bot_id: string;
  readonly actor_person_id: string;
  readonly key_name: string;
  readonly service_title: string;
  readonly approved_host: string;
  readonly single_use: number;
  readonly state: string;
  readonly expires_at: string;
  readonly thread_id: string | null;
  readonly bot_name: string | null;
  readonly bot_enabled: number | null;
}

const failed = (message: string, botId?: BotId) => (cause: unknown) =>
  new BotError({
    reason: "failed",
    message,
    ...(botId === undefined ? {} : { botId }),
    cause,
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const random = yield* SecureRandom.SecureRandom;
  // One answer at a time, so a single-use request can't be answered twice by racing calls.
  const answerLock = yield* Semaphore.make(1);

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const audit = Effect.fn("BotSecretRequests.audit")(function* (row: {
    readonly botId: string;
    readonly keyName: string;
    readonly outcome: string;
    readonly requestId: string;
  }) {
    const at = yield* nowIso;
    // One row per request and outcome: a repeated refusal adds nothing new.
    yield* sql`
      INSERT OR IGNORE INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${at}, ${row.botId}, NULL, NULL, 'admin', ${`secret-request:${row.keyName}`},
        ${row.outcome}, ${`${row.requestId}:${row.outcome}`})
    `;
  });

  const toRequest = Effect.fnUntraced(function* (row: RequestRow) {
    const environmentId = yield* environment.getEnvironmentId;
    const botId = row.bot_id as BotId;
    const request: BotSecretRequest = {
      requestId: row.request_id,
      actorPersonId: row.actor_person_id,
      botRef: { _tag: "local", environmentId, botId },
      environmentId,
      keyName: row.key_name,
      serviceTitle: row.service_title,
      approvedHost: row.approved_host,
      accessRecipients: [
        {
          label: row.bot_name?.trim() || "This bot",
          ref: { _tag: "local", environmentId, botId },
        },
      ],
      expiresAt: row.expires_at as BotSecretRequest["expiresAt"],
      singleUse: row.single_use === 1,
      state: row.state as BotSecretRequestState,
      ...(row.thread_id === null ? {} : { threadId: row.thread_id as ThreadId }),
    };
    return request;
  });

  const readRow = (requestId: string) =>
    sql<RequestRow>`
      SELECT r.*, b.name AS bot_name, b.enabled AS bot_enabled
      FROM bot_secret_request r LEFT JOIN bot b ON b.bot_id = r.bot_id
      WHERE r.request_id = ${requestId}
    `.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(failed("Could not read the secret request.")),
    );

  const setState = (requestId: string, state: BotSecretRequestState, answeredAt: string | null) =>
    sql`
      UPDATE bot_secret_request SET state = ${state}, answered_at = ${answeredAt}
      WHERE request_id = ${requestId}
    `.pipe(Effect.mapError(failed("Could not update the secret request.")));

  /** The row's state as of now: pending past its expiry is expired, a gone or off bot revokes. */
  const settle = Effect.fnUntraced(function* (row: RequestRow) {
    if (row.state !== "pending") return row;
    const now = yield* nowIso;
    const next: BotSecretRequestState | undefined =
      row.bot_enabled !== 1 ? "revoked" : row.expires_at <= now ? "expired" : undefined;
    if (next === undefined) return row;
    yield* setState(row.request_id, next, null);
    return { ...row, state: next };
  });

  const refusal = (row: RequestRow): BotSecretRequestError["reason"] | undefined => {
    switch (row.state) {
      case "pending":
        return undefined;
      case "fulfilled":
        return "already_fulfilled";
      case "cancelled":
      case "expired":
      case "revoked":
        return row.state;
      default:
        return "not_found";
    }
  };

  /** The viewer's live, pending request, or why it can't be answered. */
  const openFor = Effect.fnUntraced(function* (requestId: string, viewerPersonId: string) {
    const found = yield* readRow(requestId);
    if (found === undefined) {
      return yield* new BotSecretRequestError({ reason: "not_found", requestId });
    }
    if (found.actor_person_id !== viewerPersonId) {
      yield* audit({
        botId: found.bot_id,
        keyName: found.key_name,
        outcome: "refused-not_yours",
        requestId,
      }).pipe(Effect.ignore);
      return yield* new BotSecretRequestError({ reason: "not_yours", requestId });
    }
    const row = yield* settle(found);
    const reason = refusal(row);
    if (reason !== undefined) return yield* new BotSecretRequestError({ reason, requestId });
    return row;
  });

  const create: BotSecretRequests["Service"]["create"] = Effect.fn("BotSecretRequests.create")(
    function* (input) {
      const invalid = (message: string) =>
        new BotError({ reason: "invalid", message, botId: input.botId });
      // Only the owner sees this host's app, so only the owner's own turn may ask. Anyone else
      // would have nowhere safe to answer, and must never be asked to paste a secret in chat.
      if (input.asker.channel !== BOT_T3_CHANNEL || input.asker.id !== OWNER_PERSON_ID) {
        return yield* new BotError({
          reason: "not-allowed",
          message:
            "Only this bot's owner can give it secrets, from The Hub's secret card. Ask them in T3 Code; never ask anyone to paste a secret in a message.",
          botId: input.botId,
        });
      }
      const nameRefusal = botSecretNameRefusal(input.keyName);
      if (nameRefusal !== undefined) return yield* invalid(nameRefusal);
      const approvedHost = input.approvedHost.trim().toLowerCase();
      if (!HOST_NAME.test(approvedHost)) {
        return yield* invalid(
          "approvedHost must be a bare host name, such as grafana.example.com: no scheme, port or path.",
        );
      }
      const serviceTitle = input.serviceTitle.trim();
      if (serviceTitle === "" || serviceTitle.length > 80) {
        return yield* invalid("serviceTitle must be 1 to 80 characters.");
      }
      const requestId = `bsr_${(yield* random.uuidV4()).replaceAll("-", "")}`;
      const now = yield* DateTime.now;
      const createdAt = DateTime.formatIso(now);
      const expiresAt = DateTime.formatIso(
        DateTime.add(now, { minutes: SECRET_REQUEST_TTL_MINUTES }),
      );
      const bots = yield* sql<{ readonly enabled: number }>`
        SELECT enabled FROM bot WHERE bot_id = ${input.botId}
      `.pipe(Effect.mapError(failed("Could not read the bot.", input.botId)));
      if (bots[0]?.enabled !== 1) {
        return yield* new BotError({
          reason: "bot-disabled",
          message: "This bot is off or gone, so it can't ask for secrets.",
          botId: input.botId,
        });
      }
      yield* sql`
        INSERT INTO bot_secret_request (request_id, bot_id, actor_person_id, key_name,
          service_title, approved_host, single_use, state, thread_id, created_at, expires_at)
        VALUES (${requestId}, ${input.botId}, ${OWNER_PERSON_ID}, ${input.keyName},
          ${serviceTitle}, ${approvedHost}, 1, 'pending', ${input.threadId ?? null},
          ${createdAt}, ${expiresAt})
      `.pipe(Effect.mapError(failed("Could not record the secret request.", input.botId)));
      yield* audit({
        botId: input.botId,
        keyName: input.keyName,
        outcome: "requested",
        requestId,
      }).pipe(Effect.mapError(failed("Could not record the secret request.", input.botId)));
      const row = yield* readRow(requestId);
      return yield* toRequest(row!);
    },
  );

  const list: BotSecretRequests["Service"]["list"] = Effect.fn("BotSecretRequests.list")(
    function* (input) {
      const rows = yield* sql<RequestRow>`
        SELECT r.*, b.name AS bot_name, b.enabled AS bot_enabled
        FROM bot_secret_request r LEFT JOIN bot b ON b.bot_id = r.bot_id
        WHERE r.actor_person_id = ${input.viewerPersonId}
          AND r.state = 'pending'
          AND (${input.botId ?? null} IS NULL OR r.bot_id = ${input.botId ?? null})
        ORDER BY r.created_at DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(failed("Could not read the secret requests.")),
      );
      const settled = yield* Effect.forEach(rows, settle);
      const requests = yield* Effect.forEach(
        settled.filter((row) => row.state === "pending"),
        toRequest,
      );
      return { requests };
    },
  );

  const answer: BotSecretRequests["Service"]["answer"] = Effect.fn("BotSecretRequests.answer")(
    function* (input) {
      const row = yield* openFor(input.requestId, input.viewerPersonId);
      const botId = row.bot_id as BotId;
      const savedAt = yield* nowIso;
      const encoded = yield* encodeStored({
        keyName: row.key_name,
        approvedHost: row.approved_host,
        value: input.value,
        savedAt,
      }).pipe(Effect.orDie);
      // Stored before the request is marked, so a failed save leaves the card answerable.
      yield* store
        .set(botCredentialName(botId, row.key_name), new TextEncoder().encode(encoded))
        .pipe(Effect.mapError(failed("Could not save the secret.", botId)));
      yield* setState(row.request_id, "fulfilled", savedAt);
      yield* audit({
        botId,
        keyName: row.key_name,
        outcome: "fulfilled",
        requestId: row.request_id,
      }).pipe(Effect.mapError(failed("The secret was saved, but not recorded.", botId)));
      return { request: yield* toRequest({ ...row, state: "fulfilled" }) };
    },
    (effect) => answerLock.withPermits(1)(effect),
  );

  const cancel: BotSecretRequests["Service"]["cancel"] = Effect.fn("BotSecretRequests.cancel")(
    function* (input) {
      const row = yield* openFor(input.requestId, input.viewerPersonId);
      yield* setState(row.request_id, "cancelled", yield* nowIso);
      yield* audit({
        botId: row.bot_id,
        keyName: row.key_name,
        outcome: "cancelled",
        requestId: row.request_id,
      }).pipe(Effect.mapError(failed("Could not record the cancellation.")));
      return { request: yield* toRequest({ ...row, state: "cancelled" }) };
    },
    (effect) => answerLock.withPermits(1)(effect),
  );

  return BotSecretRequests.of({ create, list, answer, cancel });
});

export const layer = Layer.effect(BotSecretRequests, make);
