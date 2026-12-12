import {
  NonNegativeInt,
  SlackChannelId,
  type SlackError,
  SlackTeamId,
  SlackTs,
  SlackUserId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

export const SLACK_READ_TOOLS = [
  "slack_search",
  "slack_get_channel_history",
  "slack_get_thread_replies",
  "slack_get_channel_info",
  "slack_list_channels",
  "slack_get_user_profile",
  "slack_get_users",
  "slack_stream_ticket",
] as const;

export type SlackReadTool = (typeof SLACK_READ_TOOLS)[number];

interface SlackSearchArgs {
  readonly query: string;
  readonly channel_types?: ReadonlyArray<"public_channel" | "private_channel" | "mpim" | "im">;
  readonly sort?: "score" | "timestamp";
  readonly sort_dir?: "asc" | "desc";
  readonly after?: number;
  readonly before?: number;
  readonly limit?: number;
  readonly cursor?: string;
}

interface SlackGetChannelHistoryArgs {
  readonly channel_id: string;
  readonly latest?: string;
  readonly oldest?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly resolve_names?: boolean;
}

interface SlackGetThreadRepliesArgs extends SlackGetChannelHistoryArgs {
  readonly thread_ts: string;
}

interface SlackGetChannelInfoArgs {
  readonly channel_id: string;
}

interface SlackListChannelsArgs {
  readonly types?: ReadonlyArray<string>;
  /** The gateway accepts at most 200. */
  readonly limit?: number;
  readonly cursor?: string;
}

interface SlackGetUserProfileArgs {
  readonly user_id: string;
}

interface SlackGetUsersArgs {
  readonly limit?: number;
  readonly cursor?: string;
}

interface SlackStreamTicketArgs {
  readonly [key: string]: never;
}

export interface SlackToolArgs {
  readonly slack_search: SlackSearchArgs;
  readonly slack_get_channel_history: SlackGetChannelHistoryArgs;
  readonly slack_get_thread_replies: SlackGetThreadRepliesArgs;
  readonly slack_get_channel_info: SlackGetChannelInfoArgs;
  readonly slack_list_channels: SlackListChannelsArgs;
  readonly slack_get_user_profile: SlackGetUserProfileArgs;
  readonly slack_get_users: SlackGetUsersArgs;
  readonly slack_stream_ticket: SlackStreamTicketArgs;
}

const ResponseMetadata = Schema.Struct({
  next_cursor: Schema.optional(Schema.String),
});

const SearchMessage = Schema.Struct({
  author_name: Schema.optional(Schema.String),
  author_user_id: Schema.optional(Schema.String),
  channel_id: Schema.String,
  channel_name: Schema.optional(Schema.String),
  content: Schema.optional(Schema.String),
  is_author_bot: Schema.optional(Schema.Boolean),
  message_ts: Schema.String,
  permalink: Schema.optional(Schema.String),
  team_id: Schema.optional(Schema.String),
});

const HistoryReaction = Schema.Struct({
  name: Schema.String,
  count: NonNegativeInt,
  users: Schema.optional(Schema.Array(Schema.String)),
});

const HistoryMessage = Schema.Struct({
  ts: Schema.String,
  thread_ts: Schema.optional(Schema.String),
  user: Schema.optional(Schema.String),
  bot_id: Schema.optional(Schema.String),
  author_name: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  text_resolved: Schema.optional(Schema.String),
  reply_count: Schema.optional(NonNegativeInt),
  latest_reply: Schema.optional(Schema.String),
  reply_users: Schema.optional(Schema.Array(Schema.String)),
  reactions: Schema.optional(Schema.Array(HistoryReaction)),
  edited: Schema.optional(Schema.Struct({ ts: Schema.optional(Schema.String) })),
  last_read: Schema.optional(Schema.String),
  files: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.optional(Schema.String),
        permalink: Schema.optional(Schema.String),
      }),
    ),
  ),
});

const HistoryResponse = Schema.Struct({
  messages: Schema.optional(Schema.Array(HistoryMessage)),
  has_more: Schema.optional(Schema.Boolean),
  response_metadata: Schema.optional(ResponseMetadata),
});

const Channel = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  is_im: Schema.optional(Schema.Boolean),
  is_mpim: Schema.optional(Schema.Boolean),
  is_private: Schema.optional(Schema.Boolean),
  user: Schema.optional(Schema.String),
});
const ChannelDescription = Schema.Struct({ value: Schema.optional(Schema.String) });

export const SlackToolResponses = {
  slack_search: Schema.Struct({
    results: Schema.optional(
      Schema.Struct({ messages: Schema.optional(Schema.Array(SearchMessage)) }),
    ),
    response_metadata: Schema.optional(ResponseMetadata),
  }),
  slack_get_channel_history: HistoryResponse,
  slack_get_thread_replies: HistoryResponse,
  slack_get_channel_info: Schema.Struct({
    channel: Schema.optional(
      Schema.Struct({
        ...Channel.fields,
        is_channel: Schema.optional(Schema.Boolean),
        topic: Schema.optional(ChannelDescription),
        purpose: Schema.optional(ChannelDescription),
        last_read: Schema.optional(Schema.String),
        latest: Schema.optional(
          Schema.Struct({
            ts: Schema.String,
            user: Schema.optional(Schema.String),
            text: Schema.optional(Schema.String),
          }),
        ),
        unread_count_display: Schema.optional(NonNegativeInt),
      }),
    ),
  }),
  slack_list_channels: Schema.Struct({
    channels: Schema.optional(Schema.Array(Channel)),
  }),
  slack_get_user_profile: Schema.Struct({
    profile: Schema.optional(
      Schema.Struct({
        display_name: Schema.optional(Schema.String),
        real_name: Schema.optional(Schema.String),
        bot_id: Schema.optional(Schema.String),
      }),
    ),
  }),
  slack_get_users: Schema.Struct({
    members: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.optional(Schema.String),
          real_name: Schema.optional(Schema.String),
          is_bot: Schema.optional(Schema.Boolean),
          deleted: Schema.optional(Schema.Boolean),
          profile: Schema.optional(
            Schema.Struct({
              display_name: Schema.optional(Schema.String),
              real_name: Schema.optional(Schema.String),
              email: Schema.optional(Schema.String),
              image_24: Schema.optional(Schema.String),
              image_32: Schema.optional(Schema.String),
              image_48: Schema.optional(Schema.String),
              image_72: Schema.optional(Schema.String),
              image_192: Schema.optional(Schema.String),
              image_512: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    ),
    response_metadata: Schema.optional(
      Schema.Struct({ next_cursor: Schema.optional(Schema.String) }),
    ),
  }),
  slack_stream_ticket: Schema.Struct({
    ticket: Schema.String,
    stream_url: Schema.String,
    user_id: Schema.String,
    team_id: Schema.optional(Schema.String),
    expires_in: Schema.optional(Schema.Number),
  }),
} as const satisfies { readonly [T in SlackReadTool]: Schema.Top };

export type SlackToolResponse<T extends SlackReadTool> = (typeof SlackToolResponses)[T]["Type"];

export class SlackGateway extends Context.Service<
  SlackGateway,
  {
    readonly call: <T extends SlackReadTool>(
      tool: T,
      args: SlackToolArgs[T],
    ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
  }
>()("t3/slack/SlackGateway") {}

export type SlackSseFrame =
  | {
      readonly _tag: "Event";
      readonly event: string;
      readonly data: string;
      readonly id: string | undefined;
    }
  | { readonly _tag: "Id"; readonly id: string }
  | { readonly _tag: "Retry"; readonly millis: number }
  | { readonly _tag: "Keepalive" };

export class SlackEventSource extends Context.Service<
  SlackEventSource,
  {
    readonly connect: (input: {
      readonly streamUrl: string;
      readonly ticket: Redacted.Redacted<string>;
      readonly lastEventId: string | undefined;
    }) => Stream.Stream<SlackSseFrame, SlackError>;
  }
  // @effect-diagnostics-next-line deterministicKeys:off -- The two Slack ports use sibling keys in the same file.
>()("t3/slack/SlackEventSource") {}

export const SlackStreamSnapshot = Schema.Struct({
  user_id: SlackUserId,
  team_id: Schema.optional(SlackTeamId),
});
export type SlackStreamSnapshot = typeof SlackStreamSnapshot.Type;

export const SlackTrigger = Schema.Struct({
  type: Schema.String,
  state: Schema.Struct({
    event_id: Schema.String,
    event_time: Schema.optional(Schema.Number),
    kind: Schema.String,
    channel: SlackChannelId,
    channel_type: Schema.optional(Schema.String),
    ts: SlackTs,
    thread_ts: Schema.optional(SlackTs),
    author: Schema.optional(Schema.String),
    reasons: Schema.optional(Schema.Array(Schema.String)),
  }),
});
export type SlackTrigger = typeof SlackTrigger.Type;

export type SlackStreamCursor = {
  readonly lastEventId: string | undefined;
  /** Epoch milliseconds. */
  readonly lastFrameAt: number;
};
