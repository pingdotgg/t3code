import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { MobilePushDevices } from "./MobilePushDevices.ts";

const SEND_URL = "https://exp.host/--/api/v2/push/send";
const RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
// Expo's documented limits per request.
const SEND_BATCH_SIZE = 100;
const RECEIPT_BATCH_SIZE = 1000;
const REQUEST_TIMEOUT = "10 seconds";
// Expo advises waiting before asking for receipts; most are ready within 15 minutes.
export const RECEIPT_DELAY = "15 minutes";

export interface ExpoPushMessage {
  readonly to: string;
  readonly title: string;
  readonly body: string;
  readonly data: Readonly<Record<string, string>>;
}

const ExpoPushError = Schema.Struct({
  status: Schema.Literal("error"),
  details: Schema.optional(Schema.Struct({ error: Schema.optional(Schema.String) })),
});

const ExpoPushTickets = Schema.Struct({
  data: Schema.Array(
    Schema.Union([
      Schema.Struct({ status: Schema.Literal("ok"), id: Schema.String }),
      ExpoPushError,
    ]),
  ),
});

const ExpoPushReceipts = Schema.Struct({
  data: Schema.Record(
    Schema.String,
    Schema.Union([Schema.Struct({ status: Schema.Literal("ok") }), ExpoPushError]),
  ),
});

const isUnregistered = (result: { readonly status: string; readonly details?: unknown }) =>
  result.status === "error" &&
  (result as typeof ExpoPushError.Type).details?.error === "DeviceNotRegistered";

/** Sends through Expo's push API. Failures are logged, never raised: an alert is best effort. */
export class ExpoPushSender extends Context.Service<
  ExpoPushSender,
  { readonly send: (messages: ReadonlyArray<ExpoPushMessage>) => Effect.Effect<void> }
>()("l3/notifications/ExpoPushSender") {}

const make = Effect.gen(function* () {
  const devices = yield* MobilePushDevices;
  const scope = yield* Effect.scope;
  // Only needed when the Expo project turns on enhanced push security.
  const accessToken = yield* Config.Redacted("L3CODE_EXPO_ACCESS_TOKEN").pipe(
    Config.option,
    Config.map(Option.filter((token) => Redacted.value(token).trim().length > 0)),
  );
  const http = yield* HttpClient.HttpClient;
  const client = http.pipe(
    HttpClient.mapRequest((request) =>
      Option.match(accessToken, {
        onNone: () => request,
        onSome: (token) =>
          HttpClientRequest.setHeader(
            request,
            "authorization",
            `Bearer ${Redacted.value(token).trim()}`,
          ),
      }),
    ),
  );

  const postJson = <A, I>(url: string, body: unknown, schema: Schema.Codec<A, I>) =>
    client
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.timeout(REQUEST_TIMEOUT),
      );

  const forgetTokens = (tokens: ReadonlyArray<string>, source: "ticket" | "receipt") =>
    tokens.length === 0
      ? Effect.void
      : devices.removeTokens(tokens).pipe(
          Effect.andThen(
            Effect.logInfo("removed push devices Expo no longer knows", {
              count: tokens.length,
              source,
            }),
          ),
        );

  const checkReceipts = Effect.fn("ExpoPushSender.checkReceipts")(function* (
    tokenByTicket: ReadonlyMap<string, string>,
  ) {
    const unregistered: string[] = [];
    for (const ids of Arr.chunksOf([...tokenByTicket.keys()], RECEIPT_BATCH_SIZE)) {
      const receipts = yield* postJson(RECEIPTS_URL, { ids }, ExpoPushReceipts);
      for (const [id, receipt] of Object.entries(receipts.data)) {
        const token = tokenByTicket.get(id);
        if (token !== undefined && isUnregistered(receipt)) unregistered.push(token);
      }
    }
    yield* forgetTokens(unregistered, "receipt");
  });

  const sendBatch = Effect.fn("ExpoPushSender.sendBatch")(function* (
    batch: ReadonlyArray<ExpoPushMessage>,
  ) {
    const tickets = yield* postJson(
      SEND_URL,
      batch.map((message) => ({
        ...message,
        sound: "default",
        priority: "high",
        channelId: "agent-alerts",
      })),
      ExpoPushTickets,
    );
    const unregistered: string[] = [];
    const tokenByTicket = new Map<string, string>();
    tickets.data.forEach((ticket, index) => {
      const token = batch[index]?.to;
      if (token === undefined) return;
      if (ticket.status === "ok") tokenByTicket.set(ticket.id, token);
      else if (isUnregistered(ticket)) unregistered.push(token);
    });
    yield* forgetTokens(unregistered, "ticket");
    if (tokenByTicket.size > 0) {
      yield* Effect.sleep(RECEIPT_DELAY).pipe(
        Effect.andThen(checkReceipts(tokenByTicket)),
        logFailure("Expo push receipts check failed"),
        Effect.forkIn(scope),
      );
    }
  });

  return ExpoPushSender.of({
    send: Effect.fn("ExpoPushSender.send")(function* (messages) {
      yield* Effect.forEach(Arr.chunksOf(messages, SEND_BATCH_SIZE), sendBatch, {
        discard: true,
      }).pipe(logFailure("Expo push send failed"));
    }),
  });
});

function describeFailure(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : "unknown failure";
}

// Counts and causes only: request headers, tokens and message text stay out of logs.
const logFailure =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(message, { error: describeFailure(Cause.squash(cause)) }),
      ),
    );

export const layer = Layer.effect(ExpoPushSender, make);
