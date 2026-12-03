import {
  compareSlackTs,
  SLACK_DEFAULT_COMMAND,
  type SlackError,
  SlackTs,
  slackWebUrl,
  type ThreadId,
  WS_METHODS,
  type WsRpcGroup,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SlackGateway } from "../slack/SlackGateway.ts";
import * as SlackGatewayCli from "../slack/SlackGatewayCli.ts";
import * as SlackService from "../slack/SlackService.ts";
import { type SlackDraftExists, SlackWriter } from "../slack/SlackWriter.ts";
import * as ReviewAskStore from "./ReviewAskStore.ts";
import * as ReviewerSource from "./ReviewerSource.ts";
import * as SlackPeople from "./SlackPeople.ts";

type Rpcs = RpcGroup.Rpcs<typeof WsRpcGroup>;
type PayloadOf<Tag extends string> = Rpc.Payload<Rpc.ExtractTag<Rpcs, Tag>>;
type SuccessOf<Tag extends string> = Rpc.Success<Rpc.ExtractTag<Rpcs, Tag>>;

export type SendInput = PayloadOf<typeof WS_METHODS.reviewAskSend>;
type SuggestInput = PayloadOf<typeof WS_METHODS.reviewAskSuggest>;
type SearchPeopleInput = PayloadOf<typeof WS_METHODS.reviewAskSearchPeople>;
type ThreadInput = PayloadOf<typeof WS_METHODS.reviewAskStop>;
type Suggestions = SuccessOf<typeof WS_METHODS.reviewAskSuggest>;
type People = SuccessOf<typeof WS_METHODS.reviewAskSearchPeople>;
type ReviewAskRecord = ReviewAskStore.ReviewAskRecord;
type ReviewAskError = ReviewAskStore.ReviewAskError;
type Ask = NonNullable<ReviewAskRecord["ask"]>;

export class ReviewAskService extends Context.Service<
  ReviewAskService,
  {
    readonly suggest: (input: SuggestInput) => Effect.Effect<Suggestions, ReviewAskError>;
    readonly searchPeople: (input: SearchPeopleInput) => Effect.Effect<People, ReviewAskError>;
    /** Posts or drafts the ask in Slack; only a send marks the pull request ready first. */
    readonly send: (input: SendInput) => Effect.Effect<ReviewAskRecord, ReviewAskError>;
    readonly dismiss: (input: ThreadInput) => Effect.Effect<void, ReviewAskError>;
    readonly undismiss: (input: ThreadInput) => Effect.Effect<void, ReviewAskError>;
    readonly stop: (input: ThreadInput) => Effect.Effect<void, ReviewAskError>;
    /** The thread's current records, then every change to one of them. */
    readonly subscribe: (input: { readonly threadId: ThreadId }) => Stream.Stream<ReviewAskRecord>;
  }
>()("t3/reviewAsk/ReviewAskService") {}

const disabled = Effect.fail(
  new ReviewAskStore.ReviewAskError({
    reason: "disabled",
    message: "Asking for review is not available on this server.",
  }),
);

/** Stands in where the service is not provided, as in connection-level tests. */
export const unavailable: ReviewAskService["Service"] = {
  suggest: () => disabled,
  searchPeople: () => disabled,
  send: () => disabled,
  dismiss: () => disabled,
  undismiss: () => disabled,
  stop: () => disabled,
  subscribe: () => Stream.empty,
};

const SWEEP_INTERVAL = "2 minutes";
const DRAFT_WATCH_MS = 24 * 60 * 60 * 1_000;
const HISTORY_LIMIT = 100;

const decodeTs = Schema.decodeUnknownOption(SlackTs);

const slackTsOf = (millis: number) =>
  SlackTs.make(
    `${Math.floor(millis / 1_000)}.${String((millis % 1_000) * 1_000).padStart(6, "0")}`,
  );

const millisOf = (ts: SlackTs) =>
  Number(ts.slice(0, -7)) * 1_000 + Math.floor(Number(ts.slice(-6)) / 1_000);

const fail = (reason: ReviewAskError["reason"], message: string, slackError?: SlackError) =>
  new ReviewAskStore.ReviewAskError({
    reason,
    message,
    ...(slackError === undefined ? {} : { slackError }),
  });

const slackFailure = (error: SlackError | SlackDraftExists) =>
  error._tag === "SlackDraftExists"
    ? fail("draft-exists", "Slack already has a draft in this conversation.")
    : fail("slack", error.message, error);

const escapeSlackText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// A GitLab username can be someone else on another host, and a Slack id belongs to one workspace.
const mappingKey = (teamId: string | undefined, prUrl: string, gitlabUsername: string) =>
  JSON.stringify([teamId, URL.canParse(prUrl) ? new URL(prUrl).host : prUrl, gitlabUsername]);

const sameAsk = (record: ReviewAskRecord, input: ThreadInput) =>
  record.threadId === input.threadId && record.prUrl === input.prUrl;

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const store = yield* ReviewAskStore.ReviewAskStore;
  const reviewers = yield* ReviewerSource.ReviewerSource;
  const people = yield* SlackPeople.SlackPeople;
  const writer = yield* SlackWriter;
  const gateway = yield* SlackGateway;
  const slack = yield* SlackService.SlackService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const changes = yield* PubSub.unbounded<ReviewAskRecord>();

  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.reviewAskEnabled),
    Effect.orElseSucceed(() => false),
  );
  const requireEnabled = Effect.gen(function* () {
    if (!(yield* enabled)) {
      return yield* fail("disabled", "Asking for review is turned off in Labs.");
    }
  });

  const workspaceId = slack.status.pipe(
    Effect.map((status) => (status._tag === "not-connected" ? undefined : status.teamId)),
  );

  const save = (
    input: ThreadInput,
    change: (record: ReviewAskRecord) => ReviewAskRecord,
    mapping?: {
      readonly key: string;
      readonly slackUserId: Ask["reviewer"]["slackUserId"];
    },
  ) =>
    store
      .modify((data) => {
        const current = data.records.find((record) => sameAsk(record, input)) ?? {
          threadId: input.threadId,
          prUrl: input.prUrl,
          dismissed: false,
          ask: null,
        };
        const next = change(current);
        return [
          next,
          {
            records: [...data.records.filter((record) => !sameAsk(record, input)), next],
            mappings:
              mapping === undefined
                ? data.mappings
                : { ...data.mappings, [mapping.key]: mapping.slackUserId },
          },
        ] as const;
      })
      .pipe(Effect.tap((record) => PubSub.publish(changes, record)));

  const suggest = Effect.fn("ReviewAsk.suggest")(function* (input: SuggestInput) {
    yield* requireEnabled;
    const found = yield* reviewers.suggest({
      prUrl: input.prUrl,
      authorUsername: input.authorUsername,
    });
    const { mappings } = yield* store.read;
    const teamId = yield* workspaceId;
    // The directory read is cached only when it succeeds, so one failure means every later
    // lookup in this call would fail the same way.
    let slackDown = false;
    const resolved = yield* Effect.forEach(found.people, (person) =>
      Effect.gen(function* () {
        const key = mappingKey(teamId, input.prUrl, person.gitlabUsername);
        if (Object.hasOwn(mappings, key)) {
          return { ...person, slackUserId: mappings[key] ?? null };
        }
        if (slackDown) return { ...person, slackUserId: null };
        const slackUserId = yield* people.resolve(person).pipe(
          Effect.catchTags({
            SlackError: (error) => {
              slackDown = true;
              return Effect.logWarning("Could not match suggested reviewers to Slack.", {
                reason: error.reason,
              }).pipe(Effect.as(null));
            },
          }),
        );
        return { ...person, slackUserId };
      }),
    );
    return { source: found.source, people: resolved };
  });

  const searchPeople = Effect.fn("ReviewAsk.searchPeople")(function* (input: SearchPeopleInput) {
    yield* requireEnabled;
    return yield* people.search(input.query).pipe(Effect.mapError(slackFailure));
  });

  const markReady = Effect.fn("ReviewAsk.markReady")(function* (input: ThreadInput) {
    const shell = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const link = shell?.pullRequests?.find((candidate) => candidate.url === input.prUrl);
    if (shell === null || link === undefined) {
      return yield* fail("ready-failed", "This thread has no link to the pull request.");
    }
    yield* pullRequests
      .runAction({
        projectId: shell.projectId,
        host: link.host,
        repository: link.repository,
        number: link.number,
        action: "ready",
      })
      .pipe(Effect.mapError((error) => fail("ready-failed", error.message)));
  });

  const deliver = Effect.fn("ReviewAsk.deliver")(function* (input: SendInput) {
    const { reviewer, where } = input;
    const mention = `<@${reviewer.slackUserId}>`;
    const text = input.message.includes(mention) ? input.message : `${mention} ${input.message}`;
    // The message carries the merge request's title, so only the reviewer mention stays live markup.
    const markup = text.split(mention).map(escapeSlackText).join(mention);
    const channelId =
      where.kind === "dm"
        ? (yield* writer.openDm({ userId: reviewer.slackUserId })).channelId
        : where.channelId;
    const now = DateTime.formatIso(yield* DateTime.now);
    const base = {
      reviewer,
      where,
      channelId,
      message: text,
      askedHeadSha: input.headSha,
      askedAt: now,
    };
    // Marking ready and opening the DM take time in which the setting can be turned off.
    yield* requireEnabled;
    if (input.mode === "draft") {
      yield* writer.draftMessage({
        channelId,
        text: markup,
        ...(where.kind === "thread" ? { threadTs: where.threadTs } : {}),
      });
      return { ...base, state: "draft-saved", savedAt: now } satisfies Ask;
    }
    const posted =
      where.kind === "thread"
        ? yield* writer.replyToThread({ channelId, threadTs: where.threadTs, text: markup })
        : // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Slack post, not a window message.
          yield* writer.postMessage({ channelId, text: markup });
    return {
      ...base,
      state: "waiting",
      sentAt: now,
      ...(posted.permalink === null ? {} : { permalink: posted.permalink }),
    } satisfies Ask;
  });

  const send = Effect.fn("ReviewAsk.send")(function* (input: SendInput) {
    yield* requireEnabled;
    const markReadyFirst = input.mode === "send" && input.markReadyFirst;
    if (markReadyFirst) yield* markReady(input);
    const ask = yield* deliver(input).pipe(
      Effect.mapError((error) => (error._tag === "ReviewAskError" ? error : slackFailure(error))),
    );
    const { gitlabUsername, slackUserId } = input.reviewer;
    const mapping =
      gitlabUsername === undefined
        ? undefined
        : { key: mappingKey(yield* workspaceId, input.prUrl, gitlabUsername), slackUserId };
    const record = yield* save(
      input,
      (current) => ({ ...current, dismissed: false, ask }),
      mapping,
    );
    yield* Effect.logInfo("Review ask delivered.", {
      mode: input.mode,
      where: input.where.kind,
      markedReady: markReadyFirst,
    });
    return record;
  });

  const dismiss = Effect.fn("ReviewAsk.dismiss")(function* (input: ThreadInput) {
    yield* requireEnabled;
    yield* save(input, (record) => ({ ...record, dismissed: true }));
  });

  const undismiss = Effect.fn("ReviewAsk.undismiss")(function* (input: ThreadInput) {
    yield* requireEnabled;
    yield* save(input, (record) => ({ ...record, dismissed: false }));
  });

  const stop = Effect.fn("ReviewAsk.stop")(function* (input: ThreadInput) {
    yield* requireEnabled;
    yield* save(input, (record) => ({ ...record, ask: null }));
  });

  // Reads only the local store, so it stays open while the setting is off: a client that
  // subscribed before the owner turned it on still sees the first ask.
  const subscribe = (input: { readonly threadId: ThreadId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const { records } = yield* store.read;
        const ofThread = (record: ReviewAskRecord) => record.threadId === input.threadId;
        return Stream.concat(
          Stream.fromIterable(records.filter(ofThread)),
          Stream.fromSubscription(subscription).pipe(Stream.filter(ofThread)),
        );
      }),
    );

  const checkDraft = Effect.fn("ReviewAsk.checkDraft")(function* (
    record: ReviewAskRecord,
    ask: Ask & { readonly savedAt: string },
    self: string,
    teamId: Parameters<typeof slackWebUrl>[0]["teamId"] | undefined,
  ) {
    const savedTs = slackTsOf(DateTime.toEpochMillis(DateTime.makeUnsafe(ask.savedAt)));
    const response = yield* (
      ask.where.kind === "thread"
        ? gateway.call("slack_get_thread_replies", {
            channel_id: ask.channelId,
            thread_ts: ask.where.threadTs,
            oldest: savedTs,
            limit: HISTORY_LIMIT,
          })
        : gateway.call("slack_get_channel_history", {
            channel_id: ask.channelId,
            oldest: savedTs,
            limit: HISTORY_LIMIT,
          })
    ).pipe(Effect.result);
    if (Result.isFailure(response)) {
      yield* Effect.logWarning("Could not check whether a saved review ask went out.", {
        reason: response.failure.reason,
      });
      return;
    }
    const sentTs = (response.success.messages ?? []).flatMap((message) => {
      const ts = Option.getOrUndefined(decodeTs(message.ts));
      const mentionsPr = [message.text, message.text_resolved].some((text) =>
        text?.includes(record.prUrl),
      );
      return ts !== undefined &&
        message.user === self &&
        compareSlackTs(ts, savedTs) > 0 &&
        mentionsPr
        ? [ts]
        : [];
    })[0];
    if (sentTs === undefined) return;

    const where = ask.where;
    const permalink =
      teamId === undefined
        ? undefined
        : slackWebUrl({
            teamId,
            channelId: ask.channelId,
            ...(where.kind === "thread" ? { threadTs: where.threadTs } : {}),
          });
    const moved = yield* store.modify((data) => {
      const current = data.records.find((candidate) => sameAsk(candidate, record));
      if (current?.ask?.state !== "draft-saved" || current.ask.savedAt !== ask.savedAt) {
        return [undefined, data] as const;
      }
      const next: ReviewAskRecord = {
        ...current,
        ask: {
          ...current.ask,
          state: "waiting",
          sentAt: DateTime.formatIso(DateTime.makeUnsafe(millisOf(sentTs))),
          ...(permalink === undefined ? {} : { permalink }),
        },
      };
      return [
        next,
        {
          ...data,
          records: data.records.map((candidate) => (candidate === current ? next : candidate)),
        },
      ] as const;
    });
    if (moved !== undefined) {
      yield* PubSub.publish(changes, moved);
      yield* Effect.logInfo("A saved review ask was sent from Slack.");
    }
  });

  const sweepDrafts = Effect.fn("ReviewAsk.sweepDrafts")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const pending = (yield* store.read).records.flatMap((record) => {
      const ask = record.ask;
      if (ask?.state !== "draft-saved" || ask.savedAt === undefined) return [];
      const age = now - DateTime.toEpochMillis(DateTime.makeUnsafe(ask.savedAt));
      return age < DRAFT_WATCH_MS ? [{ record, ask: { ...ask, savedAt: ask.savedAt } }] : [];
    });
    if (pending.length === 0) return;

    const status = yield* slack.status;
    if (!(yield* enabled)) return;
    const self = status._tag === "not-connected" ? undefined : status.userId;
    if (self === undefined) return;
    const teamId = status._tag === "not-connected" ? undefined : status.teamId;
    yield* Effect.forEach(pending, ({ record, ask }) => checkDraft(record, ask, self, teamId), {
      discard: true,
    });
  });

  yield* Effect.sleep(SWEEP_INTERVAL).pipe(
    Effect.andThen(sweepDrafts()),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("A saved review ask check failed.", { cause: Cause.pretty(cause) }),
    ),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  );

  return ReviewAskService.of({
    suggest,
    searchPeople,
    send,
    dismiss,
    undismiss,
    stop,
    subscribe,
  });
});

// SlackLayer keeps its read gateway private, so review asks run their own over the same CLI and
// command setting; the CLI holds no state between calls.
const gatewayLayer = Layer.effect(
  SlackGateway,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    return yield* SlackGatewayCli.make({
      command: settings.getSettings.pipe(
        Effect.map((current) => current.slack.command),
        Effect.orElseSucceed(() => SLACK_DEFAULT_COMMAND),
      ),
    });
  }),
);

export const layer = Layer.effect(ReviewAskService, make).pipe(
  Layer.provide(
    Layer.mergeAll(
      ReviewAskStore.layer,
      ReviewerSource.layer,
      SlackPeople.layer.pipe(Layer.provide(gatewayLayer)),
      gatewayLayer,
    ),
  ),
);
