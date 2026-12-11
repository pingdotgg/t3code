import {
  compareSlackTs,
  type SlackActivityReason,
  SlackChannelId,
  SlackError,
  SlackTeamId,
  SlackTs,
  SlackUserId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  SlackEventSource,
  SlackGateway,
  type SlackReadTool,
  type SlackSseFrame,
  type SlackStreamSnapshot,
  type SlackToolArgs,
  type SlackToolResponse,
  SlackToolResponses,
  type SlackTrigger,
} from "./SlackGateway.ts";
import * as SlackWriter from "./SlackWriter.ts";

export const SlackFixtureState = Schema.Literals([
  "connected",
  "empty",
  "not-connected",
  "logged-out",
  "reconnecting",
  /** Connected, and the first write fails as `unavailable` before it is applied. */
  "send-fails",
]);
export type SlackFixtureState = typeof SlackFixtureState.Type;

const workspaceUrl = "https://example.slack.com";
const teamId = SlackTeamId.make("T0000000001");
// Inline images keep tests and the dev fixture off the network.
const photo = (fill: string, letter: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" fill="${fill}"/><text x="36" y="48" font-size="32" text-anchor="middle" fill="#fff">${letter}</text></svg>`,
  )}`;
const people = {
  me: { id: SlackUserId.make("U0000000001"), name: "Morgan Vale", photo: photo("#6b5bd2", "M") },
  ada: { id: SlackUserId.make("U0000000002"), name: "Ada Park", photo: photo("#2b8a6e", "A") },
  ben: { id: SlackUserId.make("U0000000003"), name: "Ben Ortiz", photo: photo("#c2571a", "B") },
  chen: { id: SlackUserId.make("U0000000004"), name: "Chen Wu" },
  bot: {
    id: SlackUserId.make("USLACKBOT"),
    name: "Slackbot",
    botId: "BFIXTUREBOT",
    photo: photo("#4a4a4a", "S"),
  },
};
type FixturePerson = { id: SlackUserId; name: string; botId?: string; photo?: string };

type FixtureChannel = {
  id: SlackChannelId;
  type: "public_channel" | "im" | "mpim";
  name?: string;
  user?: SlackUserId;
  topic?: string;
  purpose?: string;
};

const channels = {
  deploys: {
    id: SlackChannelId.make("C0000000001"),
    name: "deploys",
    type: "public_channel",
    topic: "Release train status. Ping <@U0000000002|Ada Park> for rollbacks",
  },
  design: {
    id: SlackChannelId.make("C0000000002"),
    name: "design-review",
    type: "public_channel",
    topic: "",
    purpose: "Share design drafts and coordinate reviews.",
  },
  incidents: { id: SlackChannelId.make("C0000000003"), name: "incidents", type: "public_channel" },
  adaDm: { id: SlackChannelId.make("D0000000001"), type: "im", user: people.ada.id },
  benDm: { id: SlackChannelId.make("D0000000002"), type: "im", user: people.ben.id },
  groupDm: { id: SlackChannelId.make("G0000000001"), type: "mpim" },
  botDm: { id: SlackChannelId.make("D0000000009"), type: "im", user: people.bot.id },
} satisfies Record<string, FixtureChannel>;

type FixtureMessage = {
  channel: FixtureChannel;
  author: FixturePerson;
  ts: SlackTs;
  text: string;
  reason?: SlackActivityReason;
  threadTs?: SlackTs;
  replyCount?: number;
  latestReplyTs?: SlackTs;
  replyUsers?: ReadonlyArray<FixturePerson>;
  reactions?: ReadonlyArray<{ name: string; users: ReadonlyArray<FixturePerson> }>;
};

function makeMessages(now: number): ReadonlyArray<FixtureMessage> {
  const minuteMs = 60_000;
  const dayMinutes = 24 * 60;
  // Slack timestamps are unsigned, including when a test clock starts at the Unix epoch; the floor
  // keeps the oldest message (three days and four hours back) at or after it.
  const base = Math.max(now, 4 * dayMinutes * minuteMs);
  const at = (minutesAgo: number) => {
    const millis = base - minutesAgo * minuteMs;
    const seconds = Math.floor(millis / 1_000);
    return SlackTs.make(`${seconds}.${String((millis % 1_000) * 1_000).padStart(6, "0")}`);
  };
  const threadTs = at(90);
  const replyTs = at(25);
  const mention = `<@${people.me.id}>`;

  return [
    {
      channel: channels.deploys,
      author: people.ada,
      ts: at(4),
      text: `${mention} Can you check the kite preview?`,
      reason: "mention",
      reactions: [{ name: "+1", users: [people.me, people.chen] }],
    },
    {
      channel: channels.incidents,
      author: people.chen,
      ts: at(7),
      text: `${mention} The garden map is loading again.`,
      reason: "mention",
    },
    {
      channel: channels.adaDm,
      author: people.ada,
      ts: at(12),
      text: "The pebble sketches are ready to look over.",
      reason: "dm",
      reactions: [
        { name: "eyes", users: [people.me] },
        { name: "tada", users: [people.ada] },
      ],
    },
    {
      channel: channels.groupDm,
      author: people.ben,
      ts: at(18),
      text: "I saved a seat by the window for each of us.",
      reason: "dm",
      reactions: [{ name: "tada", users: [people.me, people.ada, people.chen] }],
    },
    {
      channel: channels.design,
      author: people.chen,
      ts: replyTs,
      threadTs,
      text: "The green border gives the icons more room.",
      reason: "thread",
    },
    {
      channel: channels.botDm,
      author: people.bot,
      ts: at(34),
      text: "Reminder: refill the seed tray.",
      reason: "dm",
    },
    {
      channel: channels.benDm,
      author: people.ben,
      ts: at(55),
      text: "I moved the spare notebook to the top shelf.",
    },
    {
      channel: channels.groupDm,
      author: people.ada,
      ts: at(60),
      text: "The table by the window has room for three.",
    },
    {
      channel: channels.groupDm,
      author: people.me,
      ts: at(65),
      text: "Where should we meet for the sketch swap?",
    },
    {
      channel: channels.design,
      author: people.me,
      ts: threadTs,
      text: "Which border works better with these icons?",
      replyCount: 1,
      latestReplyTs: replyTs,
      replyUsers: [people.chen],
      reactions: [{ name: "white_check_mark", users: [people.chen] }],
    },
    {
      channel: channels.adaDm,
      author: people.me,
      ts: at(120),
      text: "Can you send over the first round of sketches?",
    },
    {
      channel: channels.groupDm,
      author: people.ada,
      ts: at(dayMinutes + 180),
      text: "Booked the window table for Thursday.",
    },
    {
      channel: channels.groupDm,
      author: people.me,
      ts: at(dayMinutes + 190),
      text: "Thursday works. Bringing the kite sketches.",
      reactions: [{ name: "+1", users: [people.ada, people.ben] }],
    },
    {
      channel: channels.groupDm,
      author: people.ben,
      ts: at(2 * dayMinutes + 200),
      text: "Who has the spare notebook?",
    },
    {
      channel: channels.groupDm,
      author: people.ada,
      ts: at(2 * dayMinutes + 210),
      text: "I left it on the top shelf.",
    },
    {
      channel: channels.groupDm,
      author: people.me,
      ts: at(3 * dayMinutes + 240),
      text: "Starting a sketch swap thread for the week.",
    },
  ];
}

function channelFields(channel: FixtureChannel) {
  return {
    id: channel.id,
    ...(channel.name === undefined ? {} : { name: channel.name }),
    ...(channel.user === undefined ? {} : { user: channel.user }),
    is_im: channel.type === "im",
    is_mpim: channel.type === "mpim",
    is_private: channel.type !== "public_channel",
  };
}

function permalink(channel: FixtureChannel, ts: SlackTs, threadTs: SlackTs | undefined) {
  const archive = `${workspaceUrl}/archives/${channel.id}/p${ts.replace(".", "")}`;
  return threadTs === undefined ? archive : `${archive}?thread_ts=${threadTs}&cid=${channel.id}`;
}

function searchMessage({ channel, author, ts, text, threadTs }: FixtureMessage) {
  return {
    author_name: author.name,
    author_user_id: author.id,
    is_author_bot: author.botId !== undefined,
    channel_id: channel.id,
    ...(channel.name === undefined ? {} : { channel_name: channel.name }),
    content: text,
    message_ts: ts,
    permalink: permalink(channel, ts, threadTs),
    team_id: teamId,
  };
}

function historyMessage({
  author,
  ts,
  text,
  threadTs,
  replyCount,
  latestReplyTs,
  replyUsers,
  reactions,
}: FixtureMessage) {
  return {
    ts,
    user: author.id,
    author_name: author.name,
    text,
    ...(author.botId === undefined ? {} : { bot_id: author.botId }),
    ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
    ...(replyCount === undefined ? {} : { reply_count: replyCount, latest_reply: latestReplyTs }),
    ...(replyUsers === undefined ? {} : { reply_users: replyUsers.map(({ id }) => id) }),
    ...(reactions === undefined
      ? {}
      : {
          reactions: reactions.map(({ name, users }) => ({
            name,
            count: users.length,
            users: users.map(({ id }) => id),
          })),
        }),
  };
}

function paginate<A>(
  items: ReadonlyArray<A>,
  { cursor, limit = items.length }: { cursor?: string; limit?: number },
) {
  const offset = cursor ? Number(cursor) : 0;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (cursor && !/^\d+$/.test(cursor))
  ) {
    return new SlackError({ reason: "failed", message: "Invalid Slack fixture page bounds." });
  }
  const end = offset + limit;
  return {
    items: items.slice(offset, end),
    nextCursor: limit > 0 && end < items.length ? String(end) : undefined,
  };
}

const decodeTimestamp = Schema.decodeUnknownOption(SlackTs);
const isSlackError = Schema.is(SlackError);
const decodeResponse: {
  readonly [T in SlackReadTool]: (
    input: unknown,
  ) => Effect.Effect<SlackToolResponse<T>, Schema.SchemaError>;
} = {
  slack_search: Schema.decodeUnknownEffect(SlackToolResponses.slack_search),
  slack_get_channel_history: Schema.decodeUnknownEffect(
    SlackToolResponses.slack_get_channel_history,
  ),
  slack_get_thread_replies: Schema.decodeUnknownEffect(SlackToolResponses.slack_get_thread_replies),
  slack_get_channel_info: Schema.decodeUnknownEffect(SlackToolResponses.slack_get_channel_info),
  slack_list_channels: Schema.decodeUnknownEffect(SlackToolResponses.slack_list_channels),
  slack_get_user_profile: Schema.decodeUnknownEffect(SlackToolResponses.slack_get_user_profile),
  slack_get_users: Schema.decodeUnknownEffect(SlackToolResponses.slack_get_users),
  slack_stream_ticket: Schema.decodeUnknownEffect(SlackToolResponses.slack_stream_ticket),
};

function history(
  messages: ReadonlyArray<FixtureMessage>,
  args: SlackToolArgs["slack_get_channel_history"],
) {
  const latest =
    args.latest === undefined ? undefined : Option.getOrUndefined(decodeTimestamp(args.latest));
  const oldest =
    args.oldest === undefined ? undefined : Option.getOrUndefined(decodeTimestamp(args.oldest));
  if (
    (args.latest !== undefined && latest === undefined) ||
    (args.oldest !== undefined && oldest === undefined)
  ) {
    return new SlackError({ reason: "failed", message: "Invalid Slack fixture timestamp bounds." });
  }
  const page = paginate(
    messages.filter(
      ({ ts }) =>
        (latest === undefined || compareSlackTs(ts, latest) < 0) &&
        (oldest === undefined || compareSlackTs(ts, oldest) > 0),
    ),
    args,
  );
  if (isSlackError(page)) return page;

  return {
    messages: page.items.map(historyMessage),
    has_more: page.nextCursor !== undefined,
    ...(page.nextCursor === undefined
      ? {}
      : { response_metadata: { next_cursor: page.nextCursor } }),
  };
}

const findChannel = (id: string): FixtureChannel | undefined =>
  Object.values<FixtureChannel>(channels).find((channel) => channel.id === id);
const channelNotFound = new SlackError({ reason: "not-found", message: "channel_not_found" });
// The fixture's bot DM refuses reads, as Slack does for some app DMs; outside the empty fixture.
const refusesAccess = (id: string, empty: boolean) =>
  !empty && (id === channels.botDm.id || findChannel(id) === undefined);

const tsMicros = (ts: SlackTs) => BigInt(ts.replace(".", ""));
function tsFromMicros(micros: bigint): SlackTs {
  const digits = micros.toString().padStart(7, "0");
  return SlackTs.make(`${digits.slice(0, -6)}.${digits.slice(-6)}`);
}

function makeResponses(
  messages: ReadonlyArray<FixtureMessage>,
  empty: boolean,
): {
  [T in SlackReadTool]: (args: SlackToolArgs[T]) => SlackToolResponse<T> | SlackError;
} {
  const findPerson = (id: string): FixturePerson | undefined =>
    Object.values(people).find((person) => person.id === id);
  const channelHistory = (id: string) =>
    messages.filter(({ channel, threadTs }) => channel.id === id && threadTs === undefined);
  const mention = `<@${people.me.id.toLowerCase()}>`;

  return {
    slack_search: (args) => {
      const query = args.query.trim().toLowerCase();
      const matches = messages.filter((message) => {
        const { author, channel, reason, text, threadTs } = message;
        if (args.channel_types !== undefined && !args.channel_types.includes(channel.type))
          return false;
        if (query === "*" && args.channel_types !== undefined) {
          return channel.type === "im" || channel.type === "mpim";
        }
        if (query.includes("is:thread")) return threadTs !== undefined;
        if (query === "from:me") return author === people.me && channel.type === "public_channel";
        if (query.includes(mention)) return reason === "mention";
        return query.length > 0 && text.toLowerCase().includes(query);
      });
      const page = paginate(args.sort_dir === "asc" ? matches.toReversed() : matches, args);
      if (isSlackError(page)) return page;
      return {
        results: { messages: page.items.map(searchMessage) },
        ...(page.nextCursor === undefined
          ? {}
          : { response_metadata: { next_cursor: page.nextCursor } }),
      };
    },
    slack_get_channel_history: (args) => {
      if (refusesAccess(args.channel_id, empty)) return channelNotFound;
      return history(channelHistory(args.channel_id), args);
    },
    slack_get_thread_replies: (args) => {
      if (refusesAccess(args.channel_id, empty)) return channelNotFound;
      const thread = messages.filter(
        (message) =>
          message.channel.id === args.channel_id &&
          (message.threadTs === undefined ? message.ts : message.threadTs) === args.thread_ts,
      );
      return history(thread.toReversed(), args);
    },
    slack_get_channel_info: ({ channel_id }) => {
      const channel = findChannel(channel_id);
      if (channel === undefined) return channelNotFound;
      if (channel.type === "mpim") {
        return new SlackError({
          reason: "missing-scope",
          message: "missing_scope",
          neededScope: "mpim:read",
        });
      }
      const topLevel = channelHistory(channel_id);
      const latest = topLevel[0];
      const isAdaDm = channel === channels.adaDm;
      const isBenDm = channel === channels.benDm;
      const lastRead = isAdaDm
        ? topLevel.at(-1)?.ts
        : isBenDm || channel === channels.deploys
          ? latest?.ts
          : undefined;
      return {
        channel: {
          ...channelFields(channel),
          is_channel: channel.type === "public_channel",
          ...(channel.topic === undefined ? {} : { topic: { value: channel.topic } }),
          ...(channel.purpose === undefined ? {} : { purpose: { value: channel.purpose } }),
          ...(latest === undefined
            ? {}
            : { latest: { ts: latest.ts, user: latest.author.id, text: latest.text } }),
          ...(lastRead === undefined ? {} : { last_read: lastRead }),
          ...(isAdaDm || isBenDm ? { unread_count_display: isAdaDm && !empty ? 1 : 0 } : {}),
        },
      };
    },
    slack_list_channels: ({ types = ["public_channel"], limit }) => ({
      channels: Object.values(channels)
        .filter(({ type }) => types.includes(type))
        .slice(0, limit)
        .map(channelFields),
    }),
    slack_get_user_profile: ({ user_id }) => {
      const person = findPerson(user_id);
      if (person === undefined)
        return new SlackError({ reason: "not-found", message: "user_not_found" });
      return {
        profile: {
          display_name: person.name,
          real_name: person.name,
          ...(person.botId === undefined ? {} : { bot_id: person.botId }),
        },
      };
    },
    slack_get_users: (args) => {
      const page = paginate(Object.values<FixturePerson>(people), args);
      if (isSlackError(page)) return page;
      return {
        members: page.items.map(({ id, name, botId, photo }) => ({
          id,
          real_name: name,
          is_bot: botId !== undefined,
          profile: {
            display_name: name,
            real_name: name,
            ...(photo === undefined ? {} : { image_72: photo }),
          },
        })),
        ...(page.nextCursor === undefined
          ? {}
          : { response_metadata: { next_cursor: page.nextCursor } }),
      };
    },
    slack_stream_ticket: () => ({
      ticket: "fixture-session-ticket",
      stream_url: "https://fixture.invalid/stream",
      user_id: people.me.id,
      team_id: teamId,
    }),
  };
}

function fixtureFrames(messages: ReadonlyArray<FixtureMessage>, empty: boolean) {
  const frames: SlackSseFrame[] = [];
  if (!empty) frames.push({ _tag: "Retry", millis: 2_000 });
  const snapshot: SlackStreamSnapshot = { user_id: people.me.id, team_id: teamId };
  frames.push({ _tag: "Event", event: "snapshot", data: JSON.stringify(snapshot), id: undefined });

  let nextEventId = 1;
  for (const { channel, author, ts, threadTs, reason } of messages) {
    if (reason === undefined) continue;
    const id = `fx-${nextEventId++}`;
    const trigger: SlackTrigger = {
      type: "trigger",
      state: {
        event_id: `fixture-event-${id}`,
        kind: "message",
        channel: channel.id,
        channel_type: channel.type === "public_channel" ? "channel" : channel.type,
        ts,
        ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
        author: author.id,
        reasons: [reason],
      },
    };
    frames.push({ _tag: "Event", event: "message", data: JSON.stringify(trigger), id });
  }
  return frames;
}

function makeWrites(
  messages: Array<FixtureMessage>,
  empty: boolean,
): {
  readonly [T in SlackWriter.SlackWriteTool]: (
    args: SlackWriter.SlackWriteArgs<T>,
    now: number,
  ) => unknown;
} {
  const nextTs = (now: number) => {
    const newest = messages.reduce((latest, { ts }) => {
      const micros = tsMicros(ts);
      return micros > latest ? micros : latest;
    }, 0n);
    const clock = BigInt(now) * 1_000n;
    return tsFromMicros(clock > newest ? clock : newest + 1n);
  };
  const unsupported = (tool: string) =>
    new SlackError({ reason: "failed", message: `The Slack fixture does not support ${tool}.` });

  return {
    slack_post_message: ({ channel_id, text }, now) => {
      const channel = findChannel(channel_id);
      if (channel === undefined || refusesAccess(channel_id, empty)) return channelNotFound;
      const ts = nextTs(now);
      messages.unshift({ channel, author: people.me, ts, text });
      return { ok: true, ts, permalink: permalink(channel, ts, undefined) };
    },
    slack_reply_to_thread: ({ channel_id, thread_ts, text }, now) => {
      const channel = findChannel(channel_id);
      if (channel === undefined || refusesAccess(channel_id, empty)) return channelNotFound;
      const parentIndex = messages.findIndex(
        (message) =>
          message.channel.id === channel_id &&
          message.ts === thread_ts &&
          (message.threadTs === undefined || message.threadTs === message.ts),
      );
      const parent = messages[parentIndex];
      if (parent === undefined) {
        return new SlackError({ reason: "not-found", message: "thread_not_found" });
      }
      const ts = nextTs(now);
      messages[parentIndex] = {
        ...parent,
        replyCount: (parent.replyCount ?? 0) + 1,
        latestReplyTs: ts,
        replyUsers: [
          people.me,
          ...(parent.replyUsers ?? []).filter((person) => person !== people.me),
        ],
      };
      messages.unshift({ channel, author: people.me, ts, threadTs: parent.ts, text });
      return { ok: true, ts, permalink: permalink(channel, ts, parent.ts) };
    },
    slack_draft_message: () => unsupported("slack_draft_message"),
    slack_open_dm: () => unsupported("slack_open_dm"),
    slack_find_user: () => unsupported("slack_find_user"),
  };
}

export const layer = (
  state: SlackFixtureState,
): Layer.Layer<SlackGateway | SlackEventSource | SlackWriter.SlackWriter> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const empty = state === "empty";
      const offline =
        state === "not-connected"
          ? new SlackError({ reason: "missing-tool", message: "The fixture gateway is missing." })
          : state === "logged-out"
            ? new SlackError({
                reason: "unauthenticated",
                message: "The fixture gateway is logged out.",
              })
            : undefined;
      const messages = empty || offline !== undefined ? [] : [...makeMessages(now)];
      const respond = makeResponses(messages, empty);
      const write = makeWrites(messages, empty);
      let failNextWrite = state === "send-fails";
      const call = Effect.fn("SlackFixture.call")(function* <T extends SlackReadTool>(
        tool: T,
        args: SlackToolArgs[T],
      ): Effect.fn.Return<SlackToolResponse<T>, SlackError> {
        if (offline !== undefined) return yield* offline;

        const response = respond[tool](args);
        if (isSlackError(response)) return yield* response;
        return yield* decodeResponse[tool](response).pipe(
          Effect.mapError(
            (cause) =>
              new SlackError({
                reason: "failed",
                message: `Invalid Slack fixture response for ${tool}.`,
                cause,
              }),
          ),
        );
      });
      const writeCall: SlackWriter.SlackWriteCall = Effect.fn("SlackFixture.write")(function* <
        T extends SlackWriter.SlackWriteTool,
      >(tool: T, args: SlackWriter.SlackWriteArgs<T>): Effect.fn.Return<unknown, SlackError> {
        if (offline !== undefined) return yield* offline;
        if (failNextWrite) {
          failNextWrite = false;
          return yield* new SlackError({
            reason: "unavailable",
            message: "The fixture dropped this write before sending it.",
          });
        }
        const response = write[tool](args, yield* Clock.currentTimeMillis);
        if (isSlackError(response)) return yield* response;
        return response;
      });
      const writer = yield* SlackWriter.make(writeCall);

      const unavailable = new SlackError({
        reason: "unavailable",
        message: "The fixture stream is unavailable.",
      });
      const frames = offline === undefined ? fixtureFrames(messages, empty) : [];
      let connections = 0;
      const connect = () => {
        if (offline !== undefined) return Stream.fail(offline);
        if (state !== "reconnecting") {
          return Stream.fromIterable(frames).pipe(Stream.concat(Stream.never));
        }
        return Stream.suspend(() =>
          ++connections === 1
            ? Stream.fromIterable(frames).pipe(Stream.concat(Stream.fail(unavailable)))
            : Stream.fail(unavailable),
        );
      };

      return Context.make(SlackGateway, { call }).pipe(
        Context.add(SlackEventSource, { connect }),
        Context.add(SlackWriter.SlackWriter, writer),
      );
    }),
  );
