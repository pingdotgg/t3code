import { SlackChannelId, SlackError, SlackTs, SlackUserId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

import {
  decodeGatewayStderr,
  decodeJson,
  exitError,
  makeProcess,
  resultError,
  stripGatewayFrames,
} from "./SlackGatewayCli.ts";

export const SLACK_WRITE_TOOLS = [
  "slack_post_message",
  "slack_reply_to_thread",
  "slack_draft_message",
  "slack_open_dm",
  "slack_find_user",
] as const;

export class SlackDraftExists extends Schema.TaggedError<SlackDraftExists>()(
  "SlackDraftExists",
  {},
) {}

const isAttachedDraft = Schema.is(
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.Literal("attached_draft_exists") }),
);
const MissingUser = Schema.Struct({
  ok: Schema.Literal(false),
  error: Schema.Literal("users_not_found"),
});
const isMissingUser = Schema.is(MissingUser);
const Success = Schema.Struct({ ok: Schema.Literal(true) });
const decodeDraft = Schema.decodeUnknownResult(Success);
const decodeMessage = Schema.decodeUnknownResult(
  Schema.Struct({
    ...Success.fields,
    ts: SlackTs,
    permalink: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeDm = Schema.decodeUnknownResult(
  Schema.Struct({ ...Success.fields, channel: Schema.Struct({ id: SlackChannelId }) }),
);
const decodeUser = Schema.decodeUnknownResult(
  Schema.Union([
    MissingUser,
    Schema.Struct({
      ...Success.fields,
      user: Schema.NullOr(
        Schema.Struct({
          id: SlackUserId,
          name: Schema.String,
          real_name: Schema.optional(Schema.String),
        }),
      ),
    }),
  ]),
);

const failedAfterSpawn = Schema.is(
  Schema.Union([
    ProcessRunner.ProcessStdinError,
    ProcessRunner.ProcessOutputLimitError,
    ProcessRunner.ProcessReadError,
  ]),
);

// Slack may already hold the message, so this must not read as a refusal.
const unknownOutcome = (message: string) => new SlackError({ reason: "unavailable", message });

type SlackWriteTool = (typeof SLACK_WRITE_TOOLS)[number];
type WriteError = SlackError | SlackDraftExists;
type MessageInput = { readonly channelId: string; readonly text: string };
type MessageResult = { readonly ts: SlackTs; readonly permalink: string | null };

export class SlackWriter extends Context.Service<
  SlackWriter,
  {
    readonly postMessage: (input: MessageInput) => Effect.Effect<MessageResult, WriteError>;
    readonly replyToThread: (
      input: MessageInput & { readonly threadTs: string },
    ) => Effect.Effect<MessageResult, WriteError>;
    readonly draftMessage: (
      input: MessageInput & { readonly threadTs?: string | undefined },
    ) => Effect.Effect<void, WriteError>;
    readonly openDm: (input: {
      readonly userId: string;
    }) => Effect.Effect<{ readonly channelId: SlackChannelId }, WriteError>;
    readonly findUserByEmail: (input: {
      readonly email: string;
    }) => Effect.Effect<
      { readonly slackUserId: SlackUserId; readonly name: string } | null,
      WriteError
    >;
  }
>()("t3/slack/SlackWriter") {}

const make = Effect.fn("SlackWriter.make")(function* (options: {
  readonly command: Effect.Effect<string>;
}) {
  const run = yield* makeProcess({ command: options.command, tools: SLACK_WRITE_TOOLS });

  const call = Effect.fn("SlackWriter.call")(function* <A>(
    tool: SlackWriteTool,
    args: object,
    decode: (body: unknown) => Result.Result<A, Schema.SchemaError>,
  ): Effect.fn.Return<A, WriteError> {
    const leavesMessage = tool !== "slack_open_dm" && tool !== "slack_find_user";
    const { code, stdout, stderr } = yield* run(tool, args).pipe(
      Effect.mapError((error) =>
        leavesMessage && failedAfterSpawn(error.cause) ? unknownOutcome(error.message) : error,
      ),
    );
    const message = `Slack CLI call to ${tool} failed (exit code ${code ?? "unavailable"}).`;
    const json = decodeJson(stdout);
    const body = Result.isSuccess(json) ? json.success : undefined;

    for (const candidate of [body, decodeGatewayStderr(stderr)]) {
      if (isAttachedDraft(candidate)) return yield* new SlackDraftExists();
      if (tool === "slack_find_user" && (code === 0 || code === 3) && isMissingUser(candidate)) {
        const decoded = decode(candidate);
        if (Result.isSuccess(decoded)) return decoded.success;
      }
      const error = resultError(candidate, message);
      if (error !== undefined) return yield* error;
    }

    if (code === 0 && Result.isSuccess(json)) {
      const decoded = decode(stripGatewayFrames(body));
      if (Result.isSuccess(decoded)) return decoded.success;
    }
    const error = exitError(code, message);
    return yield* leavesMessage && error.reason === "failed" ? unknownOutcome(message) : error;
  });

  const postMessage = Effect.fn("SlackWriter.postMessage")(function* (input: MessageInput) {
    const result = yield* call(
      "slack_post_message",
      { channel_id: input.channelId, text: input.text },
      decodeMessage,
    );
    return { ts: result.ts, permalink: result.permalink ?? null };
  });

  const replyToThread = Effect.fn("SlackWriter.replyToThread")(function* (
    input: MessageInput & { readonly threadTs: string },
  ) {
    const result = yield* call(
      "slack_reply_to_thread",
      { channel_id: input.channelId, thread_ts: input.threadTs, text: input.text },
      decodeMessage,
    );
    return { ts: result.ts, permalink: result.permalink ?? null };
  });

  const draftMessage = Effect.fn("SlackWriter.draftMessage")(function* (
    input: MessageInput & { readonly threadTs?: string | undefined },
  ) {
    yield* call(
      "slack_draft_message",
      { channel_id: input.channelId, thread_ts: input.threadTs, text: input.text },
      decodeDraft,
    );
  });

  const openDm = Effect.fn("SlackWriter.openDm")(function* (input: { readonly userId: string }) {
    const result = yield* call("slack_open_dm", { user_id: input.userId }, decodeDm);
    return { channelId: result.channel.id };
  });

  const findUserByEmail = Effect.fn("SlackWriter.findUserByEmail")(function* (input: {
    readonly email: string;
  }) {
    const result = yield* call("slack_find_user", { email: input.email }, decodeUser);
    if (!result.ok || result.user === null) return null;
    return { slackUserId: result.user.id, name: result.user.real_name || result.user.name };
  });

  return SlackWriter.of({ postMessage, replyToThread, draftMessage, openDm, findUserByEmail });
});

export const layer = (options: { readonly command: Effect.Effect<string> }) =>
  Layer.effect(SlackWriter, make(options));
