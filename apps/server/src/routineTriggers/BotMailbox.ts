/**
 * Mail received in a bot's own mailbox, for gmail_received routines. A MailboxSource reads one
 * mailbox from a cursor; the poller reads each bot that has such a routine once a minute and
 * hands new mail to the routine router. The Gmail source signs in as a Google service account
 * with domain-wide delegation to the bot's mailbox (read-only scope), configured as a secret.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- RS256 signing; Effect's Crypto has no RSA signer.
import * as NodeCrypto from "node:crypto";

import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { isScheduledTaskEventSchedule } from "@t3tools/contracts/scheduledTask";
import { type BotId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { type MailboxMessage, RoutineEventRouter } from "./RoutineEventRouter.ts";

export class MailboxError extends Schema.TaggedError<MailboxError>()("MailboxError", {
  /** cursor_expired: the mailbox no longer has history that old; start again from now. */
  reason: Schema.Literals(["unreachable", "refused", "cursor_expired", "bad_response"]),
  detail: Schema.String,
}) {}

export interface MailboxSource {
  /** Where "now" is: later polls return mail that arrived after it. */
  readonly start: Effect.Effect<string, MailboxError>;
  readonly poll: (
    cursor: string,
  ) => Effect.Effect<
    { readonly messages: ReadonlyArray<MailboxMessage>; readonly cursor: string },
    MailboxError
  >;
}

export class BotMailboxes extends Context.Service<
  BotMailboxes,
  { readonly forBot: (botId: BotId) => Effect.Effect<Option.Option<MailboxSource>> }
>()("t3/routineTriggers/BotMailbox/BotMailboxes") {}

export class MailboxPoller extends Context.Service<
  MailboxPoller,
  { readonly pollOnce: Effect.Effect<void> }
>()("t3/routineTriggers/BotMailbox/MailboxPoller") {}

const POLL_EVERY = "1 minute";

export const layerPoller = Layer.effect(
  MailboxPoller,
  Effect.gen(function* () {
    const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
    const router = yield* RoutineEventRouter;
    const mailboxes = yield* BotMailboxes;
    const sql = yield* SqlClient.SqlClient;

    const saveCursor = Effect.fn("MailboxPoller.saveCursor")(function* (
      botId: string,
      cursor: string,
    ) {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO routine_mailbox_cursor (bot_id, cursor, updated_at)
        VALUES (${botId}, ${cursor}, ${at})
        ON CONFLICT (bot_id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at
      `;
    });

    const pollBot = Effect.fn("MailboxPoller.pollBot")(function* (botId: BotId) {
      const source = yield* mailboxes.forBot(botId);
      if (Option.isNone(source)) return;
      const [row] = yield* sql<{ cursor: string }>`
        SELECT cursor FROM routine_mailbox_cursor WHERE bot_id = ${botId}
      `;
      if (row === undefined) return yield* saveCursor(botId, yield* source.value.start);
      const polled = yield* source.value.poll(row.cursor).pipe(
        Effect.catchTags({
          MailboxError: (error) =>
            error.reason === "cursor_expired"
              ? source.value.start.pipe(Effect.map((cursor) => ({ messages: [], cursor })))
              : Effect.fail(error),
        }),
      );
      for (const message of polled.messages) yield* router.mailReceived(botId, message);
      yield* saveCursor(botId, polled.cursor);
    });

    const pollOnce = Effect.gen(function* () {
      const { tasks } = yield* scheduled.list();
      const botIds = new Set(
        tasks.flatMap((task) =>
          task.enabled &&
          isScheduledTaskEventSchedule(task.schedule) &&
          task.schedule.type === "gmail_received"
            ? [task.schedule.botId]
            : [],
        ),
      );
      for (const botId of botIds)
        yield* pollBot(botId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("reading a bot's mailbox failed", { botId, cause }),
          ),
        );
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("mailbox poll failed", { cause })),
      Effect.withSpan("MailboxPoller.pollOnce"),
    );

    return MailboxPoller.of({ pollOnce });
  }),
);

/** The poller, running once a minute for the server's lifetime. */
export const layerPollerRunning = Layer.effectDiscard(
  MailboxPoller.pipe(
    Effect.flatMap((poller) =>
      poller.pollOnce.pipe(Effect.repeat(Schedule.spaced(POLL_EVERY)), Effect.forkScoped),
    ),
  ),
).pipe(Layer.provideMerge(layerPoller));

/** One bot's Google mailbox: a service account with domain-wide delegation to `mailbox`. */
export const GmailBotConfig = Schema.Struct({
  mailbox: Schema.String.check(Schema.isPattern(/^[^@\s]+@[^@\s]+$/)),
  clientEmail: Schema.String,
  privateKey: Schema.String.check(Schema.isPattern(/BEGIN (RSA )?PRIVATE KEY/)),
});
export type GmailBotConfig = typeof GmailBotConfig.Type;
const decodeGmailConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(GmailBotConfig));

/** Secret store name for a bot's Gmail config: `gmail-bot-` and a hash of the bot id. */
export const gmailSecretName = (botId: string) =>
  `gmail-bot-${bytesToHex(sha256(new TextEncoder().encode(botId))).slice(0, 32)}`;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const str = (value: unknown) => (typeof value === "string" ? value : undefined);
const addressOf = (from: string) => (/<([^>]+)>/u.exec(from)?.[1] ?? from).trim().toLowerCase();

/** A Gmail messages.get (format=metadata) result as the routine router reads mail. */
export function mailboxMessageOf(message: unknown, mailbox: string): MailboxMessage {
  const json = record(message);
  const headers = new Map(
    (Array.isArray(record(json.payload).headers) ? (record(json.payload).headers as unknown[]) : [])
      .map(record)
      .map((header) => [str(header.name)?.toLowerCase() ?? "", str(header.value) ?? ""] as const),
  );
  const from = headers.get("from") ?? "";
  const labels = Array.isArray(json.labelIds) ? json.labelIds : [];
  const autoSubmitted = headers.get("auto-submitted");
  return {
    id: str(json.id) ?? "",
    from,
    subject: headers.get("subject") ?? "",
    snippet: str(json.snippet) ?? "",
    fromSelf: labels.includes("SENT") || addressOf(from) === mailbox.toLowerCase(),
    fromBot:
      (autoSubmitted !== undefined && autoSubmitted.toLowerCase() !== "no") ||
      headers.has("list-id") ||
      /^(bulk|list|junk)$/iu.test(headers.get("precedence") ?? "") ||
      /^(no-?reply|do-?not-?reply|mailer-daemon)@/iu.test(addressOf(from)),
  };
}

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me/";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");
const encodeClaims = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      iss: Schema.String,
      sub: Schema.String,
      scope: Schema.String,
      aud: Schema.String,
      iat: Schema.Number,
      exp: Schema.Number,
    }),
  ),
);

export const makeGmailSource = (
  config: GmailBotConfig,
  http: HttpClient.HttpClient,
): MailboxSource => {
  const fail = (reason: MailboxError["reason"], detail: string) =>
    new MailboxError({ reason, detail });
  let token: { readonly value: string; readonly expiresAt: number } | null = null;

  const accessToken = Effect.gen(function* () {
    const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
    if (token !== null && token.expiresAt > now + 60) return token.value;
    const header = base64url('{"alg":"RS256","typ":"JWT"}');
    const claims = base64url(
      yield* encodeClaims({
        iss: config.clientEmail,
        sub: config.mailbox,
        scope: SCOPE,
        aud: TOKEN_URL,
        iat: now,
        exp: now + 3600,
      }).pipe(
        Effect.mapError(() => fail("bad_response", "The sign-in claims could not be encoded.")),
      ),
    );
    const signature = yield* Effect.try({
      try: () =>
        NodeCrypto.createSign("RSA-SHA256")
          .update(`${header}.${claims}`)
          .sign(config.privateKey)
          .toString("base64url"),
      catch: () => fail("refused", "The service account key could not sign."),
    });
    const response = yield* http
      .execute(
        HttpClientRequest.post(TOKEN_URL).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyUrlParams([
            ["grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
            ["assertion", `${header}.${claims}.${signature}`],
          ]),
        ),
      )
      .pipe(Effect.mapError(() => fail("unreachable", "Google's token endpoint is unreachable.")));
    const body = record(yield* response.json.pipe(Effect.orElseSucceed(() => ({}))));
    const value = str(body.access_token);
    if (response.status !== 200 || value === undefined)
      return yield* fail("refused", `Google refused the delegation (${response.status}).`);
    token = {
      value,
      expiresAt: now + (typeof body.expires_in === "number" ? body.expires_in : 3600),
    };
    return value;
  });

  const get = Effect.fn("GmailSource.get")(function* (path: string) {
    const bearer = yield* accessToken;
    const response = yield* http
      .execute(
        HttpClientRequest.get(`${GMAIL}${path}`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(Redacted.make(bearer)),
        ),
      )
      .pipe(Effect.mapError(() => fail("unreachable", "Gmail is unreachable.")));
    if (response.status === 404 && path.startsWith("history"))
      return yield* fail("cursor_expired", "Gmail no longer has that history.");
    if (response.status !== 200)
      return yield* fail("refused", `Gmail answered ${response.status}.`);
    return record(yield* response.json.pipe(Effect.orElseSucceed(() => ({}))));
  });

  return {
    start: get("profile").pipe(
      Effect.flatMap((profile) => {
        const historyId = str(profile.historyId);
        return historyId === undefined
          ? Effect.fail(fail("bad_response", "Gmail sent no history id."))
          : Effect.succeed(historyId);
      }),
    ),
    poll: Effect.fn("GmailSource.poll")(function* (cursor: string) {
      const ids: Array<string> = [];
      let next = cursor;
      let pageToken: string | undefined;
      do {
        const page = yield* get(
          `history?startHistoryId=${encodeURIComponent(cursor)}&historyTypes=messageAdded&labelId=INBOX${
            pageToken === undefined ? "" : `&pageToken=${encodeURIComponent(pageToken)}`
          }`,
        );
        for (const entry of Array.isArray(page.history) ? page.history : [])
          for (const added of Array.isArray(record(entry).messagesAdded)
            ? (record(entry).messagesAdded as unknown[])
            : []) {
            const id = str(record(record(added).message).id);
            if (id !== undefined && !ids.includes(id)) ids.push(id);
          }
        next = str(page.historyId) ?? next;
        pageToken = str(page.nextPageToken);
      } while (pageToken !== undefined);
      const messages: Array<MailboxMessage> = [];
      for (const id of ids) {
        const message = yield* get(
          `messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Auto-Submitted&metadataHeaders=List-Id&metadataHeaders=Precedence`,
        );
        messages.push(mailboxMessageOf(message, config.mailbox));
      }
      return { messages, cursor: next };
    }),
  };
};

/** Gmail mailboxes from each bot's service-account config in the server secret store. */
export const layerGmail = Layer.effect(
  BotMailboxes,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const http = yield* HttpClient.HttpClient;
    const sources = new Map<string, { readonly json: string; readonly source: MailboxSource }>();
    return BotMailboxes.of({
      forBot: Effect.fn("BotMailboxes.forBot")(function* (botId: BotId) {
        const stored = yield* secrets
          .get(gmailSecretName(botId))
          .pipe(Effect.orElseSucceed(Option.none));
        if (Option.isNone(stored)) return Option.none();
        const json = new TextDecoder().decode(stored.value);
        const cached = sources.get(botId);
        if (cached?.json === json) return Option.some(cached.source);
        const config = yield* decodeGmailConfig(json).pipe(Effect.option);
        if (Option.isNone(config)) {
          yield* Effect.logWarning("a bot's Gmail config is not valid", { botId });
          return Option.none();
        }
        const source = makeGmailSource(config.value, http);
        sources.set(botId, { json, source });
        return Option.some(source);
      }),
    });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
