/**
 * The Slack Web API and Socket Mode, as one port per bot's Slack app. Tests stand a fake behind
 * it; the live layer speaks HTTPS and the Socket Mode WebSocket. Tokens never leave this module
 * except in the Authorization header.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export class SlackApiError extends Schema.TaggedError<SlackApiError>()("SlackApiError", {
  method: Schema.String,
  /** Slack's error code, such as channel_not_found or invalid_auth. */
  code: Schema.String,
}) {
  override get message(): string {
    return `Slack ${this.method} failed: ${this.code}.`;
  }
}

export interface SlackTokens {
  /** xoxb-: the bot token, for the Web API. */
  readonly botToken: string;
  /** xapp-: the app-level token with connections:write, for Socket Mode. */
  readonly appToken: string;
}

export interface SlackMessage {
  readonly channel: string;
  readonly threadTs?: string;
  readonly text: string;
  readonly blocks?: ReadonlyArray<unknown>;
  /** Slack message metadata; routines carry their bot-to-bot hop count here. */
  readonly metadata?: {
    readonly event_type: string;
    readonly event_payload: Record<string, unknown>;
  };
}

/** One Socket Mode envelope: an Events API callback or an interaction. Acked by the port. */
export interface SlackEnvelope {
  readonly type: string;
  readonly payload: unknown;
}

export interface SlackClient {
  readonly authTest: Effect.Effect<
    { readonly userId: string; readonly botId: string; readonly teamId: string },
    SlackApiError
  >;
  /** auth.revoke: the bot token stops working everywhere; the app needs a fresh install. */
  readonly revoke: Effect.Effect<void, SlackApiError>;
  readonly postMessage: (
    message: SlackMessage,
  ) => Effect.Effect<{ readonly ts: string }, SlackApiError>;
  readonly postEphemeral: (input: {
    readonly channel: string;
    readonly user: string;
    readonly threadTs?: string;
    readonly text: string;
  }) => Effect.Effect<void, SlackApiError>;
  readonly userInfo: (userId: string) => Effect.Effect<
    {
      readonly email: string | undefined;
      readonly displayName: string;
      readonly isBot: boolean;
    },
    SlackApiError
  >;
  /** Runs until the scope closes, handing each envelope over after acking it. Reconnects. */
  readonly listen: (
    onEnvelope: (envelope: SlackEnvelope) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class SlackApi extends Context.Service<
  SlackApi,
  { readonly client: (tokens: SlackTokens) => SlackClient }
>()("t3/slack/SlackApi") {}

const SLACK_API = "https://slack.com/api/";
const encodeAck = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ envelope_id: Schema.String })),
);

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const makeWs = yield* Socket.WebSocketConstructor;

  const client = (tokens: SlackTokens): SlackClient => {
    const call = Effect.fn("SlackApi.call")(function* (
      method: string,
      token: string,
      body: Record<string, unknown>,
    ) {
      const fail = (code: string) => new SlackApiError({ method, code });
      const response = yield* http
        .execute(
          HttpClientRequest.post(`${SLACK_API}${method}`).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bearerToken(Redacted.make(token)),
            HttpClientRequest.bodyJsonUnsafe(body),
          ),
        )
        .pipe(Effect.mapError(() => fail("unreachable")));
      const json = record(yield* response.json.pipe(Effect.orElseSucceed(() => ({}))));
      if (json.ok !== true) return yield* fail(text(json.error) ?? `http_${response.status}`);
      return json;
    });

    const listenOnce = Effect.fn("SlackApi.listenOnce")(function* (
      onEnvelope: (envelope: SlackEnvelope) => Effect.Effect<void>,
    ) {
      const opened = yield* call("apps.connections.open", tokens.appToken, {});
      const url = text(opened.url);
      if (url === undefined)
        return yield* new SlackApiError({ method: "apps.connections.open", code: "no_url" });
      const socket = yield* Socket.makeWebSocket(url, { openTimeout: "10 seconds" }).pipe(
        Effect.provideService(Socket.WebSocketConstructor, (wsUrl, options) => {
          const ws = makeWs(wsUrl, options);
          ws.addEventListener("error", () => undefined);
          return ws;
        }),
      );
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      const decoder = new TextDecoder();
      const parse = (frame: string | Uint8Array) => {
        try {
          return record(JSON.parse(typeof frame === "string" ? frame : decoder.decode(frame)));
        } catch {
          return {};
        }
      };
      while (true) {
        for (const frame of yield* reader.pull) {
          const message = parse(frame);
          const type = text(message.type);
          // Slack asks for a reconnect; ending this pass makes the loop open a new socket.
          if (type === "disconnect") return;
          const envelopeId = text(message.envelope_id);
          if (envelopeId === undefined || type === undefined) continue;
          yield* writer.write(yield* encodeAck({ envelope_id: envelopeId }));
          yield* onEnvelope({ type, payload: message.payload }).pipe(Effect.forkDetach);
        }
      }
    });

    return {
      authTest: call("auth.test", tokens.botToken, {}).pipe(
        Effect.map((json) => ({
          userId: text(json.user_id) ?? "",
          botId: text(json.bot_id) ?? "",
          teamId: text(json.team_id) ?? "",
        })),
      ),
      revoke: call("auth.revoke", tokens.botToken, {}).pipe(Effect.asVoid),
      postMessage: (message) =>
        call("chat.postMessage", tokens.botToken, {
          channel: message.channel,
          text: message.text,
          ...(message.threadTs === undefined ? {} : { thread_ts: message.threadTs }),
          ...(message.blocks === undefined ? {} : { blocks: message.blocks }),
          ...(message.metadata === undefined ? {} : { metadata: message.metadata }),
          unfurl_links: false,
        }).pipe(Effect.map((json) => ({ ts: text(json.ts) ?? "" }))),
      postEphemeral: (input) =>
        call("chat.postEphemeral", tokens.botToken, {
          channel: input.channel,
          user: input.user,
          text: input.text,
          ...(input.threadTs === undefined ? {} : { thread_ts: input.threadTs }),
        }).pipe(Effect.asVoid),
      userInfo: (userId) =>
        call("users.info", tokens.botToken, { user: userId }).pipe(
          Effect.map((json) => {
            const user = record(json.user);
            const profile = record(user.profile);
            return {
              email: text(profile.email),
              displayName:
                text(profile.display_name) || text(profile.real_name) || text(user.name) || userId,
              isBot: user.is_bot === true,
            };
          }),
        ),
      listen: (onEnvelope) =>
        Effect.scoped(listenOnce(onEnvelope)).pipe(
          Effect.catchCause((cause) => Effect.logWarning("slack: socket mode dropped", { cause })),
          Effect.andThen(Effect.sleep("5 seconds")),
          Effect.forever,
          Effect.forkScoped,
          Effect.asVoid,
        ),
    };
  };

  return SlackApi.of({ client });
});

export const layer = Layer.effect(SlackApi, make).pipe(
  Layer.provide(Layer.merge(FetchHttpClient.layer, NodeSocket.layerWebSocketConstructor)),
);
