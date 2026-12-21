/**
 * TruSphere's side of a team bot's Slack app once TruSphere receives its events over HTTP
 * (TruSphere `services/bots/slack/FEATURE.md`): who receives them now, and the events waiting in
 * its inbox for this host. Off unless `botsSlackTruSphereInbox` is set.
 */
import type { SignedHttpError } from "@t3tools/extension-api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import type { SlackEnvelope } from "./SlackApi.ts";

const LABEL = "slack-inbox";

/** TruSphere's `receiverFor`: `receiver` is `local_socket` or `trusphere_http`. */
export interface SlackReceiver {
  readonly receiver: string;
  readonly cutover: string;
}

export class SlackInbox extends Context.Service<
  SlackInbox,
  {
    readonly enabled: Effect.Effect<boolean>;
    /** None while TruSphere can't say: flags off (404), not signed in, or unreachable. */
    readonly receiver: (trusphereBotId: string) => Effect.Effect<Option.Option<SlackReceiver>>;
    /** Pops up to 50 events, oldest first; none when TruSphere can't give any (404, 503). */
    readonly drain: (trusphereBotId: string) => Effect.Effect<ReadonlyArray<SlackEnvelope>>;
  }
>()("t3/slack/SlackInbox") {}

const ReceiverReply = Schema.Struct({
  data: Schema.Struct({ receiver: Schema.String, cutover: Schema.String }),
});
const DrainReply = Schema.Struct({
  data: Schema.Struct({
    entries: Schema.Array(Schema.Struct({ kind: Schema.String, payload: Schema.Unknown })),
  }),
});

const path = (trusphereBotId: string, rest: string) =>
  `/api/v1/bots/${encodeURIComponent(trusphereBotId)}/slack/${rest}`;

const logRefusal = (what: string) => (error: SignedHttpError) =>
  Effect.logDebug(`slack: TruSphere's ${what} is unavailable`, {
    reason: error.reason,
    status: error.status,
    code: error.code,
  });

const layer = Layer.effect(
  SlackInbox,
  Effect.gen(function* () {
    const client = yield* SignedHttpClient.SignedHttpClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    return SlackInbox.of({
      enabled: settings.getSettings.pipe(
        Effect.map((current) => current.botsSlackTruSphereInbox),
        Effect.orElseSucceed(() => false),
      ),
      receiver: Effect.fn("SlackInbox.receiver")(function* (trusphereBotId: string) {
        const request = {
          method: "GET",
          path: path(trusphereBotId, "receiver"),
          label: LABEL,
        } as const;
        return yield* client.json(request, ReceiverReply).pipe(
          Effect.map((reply) => Option.some(reply.data)),
          Effect.catch((error) =>
            logRefusal("Slack receiver")(error).pipe(Effect.as(Option.none())),
          ),
        );
      }),
      drain: Effect.fn("SlackInbox.drain")(function* (trusphereBotId: string) {
        const request = {
          method: "POST",
          path: path(trusphereBotId, "inbox/drain"),
          label: LABEL,
        } as const;
        return yield* client.json(request, DrainReply).pipe(
          Effect.map((reply) =>
            reply.data.entries.map((entry): SlackEnvelope => ({
              type: entry.kind,
              payload: entry.payload,
            })),
          ),
          Effect.catch((error) => logRefusal("Slack inbox")(error).pipe(Effect.as([]))),
        );
      }),
    });
  }),
);

/** Signed with the server's TruSphere binding, as Team Relay people cards are. */
export const layerLive = layer.pipe(
  Layer.provide(
    SignedHttpClient.layerLive.pipe(
      Layer.provide(KevBinding.layerSignedHttpCredential.pipe(Layer.provide(KevBinding.layerLive))),
    ),
  ),
);
