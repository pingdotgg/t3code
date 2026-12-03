import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  PullRequestOperationError,
  SlackChannelId,
  SlackError,
  type SlackConnectionStatus,
  SlackTeamId,
  SlackTs,
  SlackUserId,
  ThreadId,
  type PullRequestActionInput,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { v2PullRequestThread } from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  SlackGateway,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
} from "../slack/SlackGateway.ts";
import * as SlackService from "../slack/SlackService.ts";
import { SlackDraftExists, SlackWriter } from "../slack/SlackWriter.ts";
import * as ReviewAskService from "./ReviewAskService.ts";
import * as ReviewAskStore from "./ReviewAskStore.ts";
import { ReviewerSource } from "./ReviewerSource.ts";
import { SlackPeople } from "./SlackPeople.ts";

const NOW = Date.parse("2026-12-03T10:00:00.000Z");
const NOW_ISO = "2026-12-03T10:00:00.000Z";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const slackTsAt = (millis: number) =>
  SlackTs.make(
    `${Math.floor(millis / 1_000)}.${String((millis % 1_000) * 1_000).padStart(6, "0")}`,
  );

const THREAD = ThreadId.make("thread-review-ask");
const OTHER_THREAD = ThreadId.make("thread-other");
const PROJECT = ProjectId.make("project-app");
const PR_URL = "https://gitlab.example.com/group/app/-/merge_requests/7";
const ME = SlackUserId.make("U0000000001");
const ADA = SlackUserId.make("U0000000002");
const BEN = SlackUserId.make("U0000000003");
const TEAM = SlackTeamId.make("T0000000001");
const DM = SlackChannelId.make("D0000000001");
const CHANNEL = SlackChannelId.make("C0000000001");
const ORIGIN_TS = SlackTs.make("1764750000.000100");
const SENT_PERMALINK = "https://example.slack.com/archives/D0000000001/p1764756000000100";

const connected: SlackConnectionStatus = { _tag: "connected", userId: ME, teamId: TEAM };

const link: ThreadPullRequestLink = {
  host: "gitlab.example.com",
  repository: "group/app",
  number: 7,
  url: PR_URL,
  source: "manual",
  linkedAt: "2026-12-03T09:00:00.000Z",
  snapshot: null,
  stack: null,
};

const reviewer = { slackUserId: ADA, name: "Ada Park", gitlabUsername: "ada.park" };
const threadWhere = { kind: "thread" as const, channelId: CHANNEL, threadTs: ORIGIN_TS };

const sendInput = (
  overrides: Partial<ReviewAskService.SendInput> = {},
): ReviewAskService.SendInput => ({
  threadId: THREAD,
  prUrl: PR_URL,
  reviewer,
  where: { kind: "dm" },
  message: `Could you review !7 when you have a moment?\n${PR_URL}`,
  markReadyFirst: false,
  mode: "send",
  headSha: "abc123",
  ...overrides,
});

type HistoryMessage = NonNullable<
  SlackToolResponse<"slack_get_channel_history">["messages"]
>[number];

interface Options {
  readonly enabled?: boolean;
  readonly links?: ReadonlyArray<ThreadPullRequestLink>;
  readonly readyFails?: boolean;
  readonly writerFailure?: SlackError | SlackDraftExists;
  /** Runs inside the two prerequisites of a write: marking ready and opening the DM. */
  readonly prerequisite?: Effect.Effect<void>;
  readonly status?: SlackConnectionStatus;
  readonly history?: Readonly<Record<string, ReadonlyArray<HistoryMessage>>>;
  readonly seed?: ReadonlyArray<ReviewAskStore.ReviewAskRecord>;
  readonly suggestions?: {
    readonly source: "reviewdesk" | "gitlab" | "none";
    readonly people: ReadonlyArray<{
      readonly name: string;
      readonly gitlabUsername: string;
      readonly reasons: ReadonlyArray<string>;
    }>;
  };
  readonly resolve?: (gitlabUsername: string) => Effect.Effect<SlackUserId | null, SlackError>;
}

type Handlers = {
  readonly [T in SlackReadTool]?: (
    args: SlackToolArgs[T],
  ) => Effect.Effect<SlackToolResponse<T>, SlackError>;
};

const makeHarness = Effect.fnUntraced(function* (options: Options = {}) {
  const calls: Array<string> = [];
  const writes: Array<{ readonly method: string; readonly input: unknown }> = [];
  const reads: Array<{
    readonly tool: SlackReadTool;
    readonly channelId: string;
    readonly threadTs?: string;
  }> = [];
  const actions: Array<PullRequestActionInput> = [];
  const resolved: Array<string> = [];
  const status = yield* Ref.make(options.status ?? connected);
  const statusReads = yield* Queue.unbounded<void>();

  const write = <A>(method: string, input: unknown, result: A) =>
    Effect.suspend(() => {
      calls.push(`slack:${method}`);
      writes.push({ method, input });
      const outcome =
        options.writerFailure === undefined
          ? Effect.succeed(result)
          : Effect.fail(options.writerFailure);
      return method === "openDm"
        ? (options.prerequisite ?? Effect.void).pipe(Effect.andThen(outcome))
        : outcome;
    });

  const history = (channelId: string) => {
    calls.push("slack:read");
    return Effect.succeed({ messages: [...(options.history?.[channelId] ?? [])] });
  };
  const handlers: Handlers = {
    slack_get_channel_history: (args) => {
      reads.push({ tool: "slack_get_channel_history", channelId: args.channel_id });
      return history(args.channel_id);
    },
    slack_get_thread_replies: (args) => {
      reads.push({
        tool: "slack_get_thread_replies",
        channelId: args.channel_id,
        threadTs: args.thread_ts,
      });
      return history(args.channel_id);
    },
  };

  // In memory, so a sweep pass never waits on disk and each TestClock tick settles before the next.
  const stored = yield* Ref.make<ReviewAskStore.ReviewAskData>({
    records: options.seed ?? [],
    mappings: {},
  });

  const dependencies = Layer.mergeAll(
    Layer.succeed(
      ReviewAskStore.ReviewAskStore,
      ReviewAskStore.ReviewAskStore.of({
        read: Ref.get(stored),
        modify: (change) => Ref.modify(stored, change),
      }),
    ),
    ServerSettings.layerTest({ reviewAskEnabled: options.enabled ?? true }),
    Layer.succeed(
      ReviewerSource,
      ReviewerSource.of({
        suggest: () =>
          Effect.sync(() => {
            calls.push("reviewers");
            return options.suggestions ?? { source: "reviewdesk", people: [] };
          }),
      }),
    ),
    Layer.succeed(
      SlackPeople,
      SlackPeople.of({
        search: () =>
          Effect.sync(() => {
            calls.push("slack:search");
            return [{ slackUserId: BEN, name: "Ben Ortiz" }];
          }),
        resolve: ({ gitlabUsername }) =>
          Effect.suspend(() => {
            calls.push("slack:resolve");
            resolved.push(gitlabUsername);
            return options.resolve?.(gitlabUsername) ?? Effect.succeed(null);
          }),
      }),
    ),
    Layer.succeed(
      SlackWriter,
      SlackWriter.of({
        postMessage: (input) =>
          write("postMessage", input, {
            ts: SlackTs.make("1764756000.000100"),
            permalink: SENT_PERMALINK,
          }),
        replyToThread: (input) =>
          write("replyToThread", input, { ts: SlackTs.make("1764756000.000200"), permalink: null }),
        draftMessage: (input) => write("draftMessage", input, undefined),
        openDm: (input) => write("openDm", input, { channelId: DM }),
        findUserByEmail: () => Effect.die("findUserByEmail is not used here"),
      }),
    ),
    Layer.succeed(
      SlackGateway,
      SlackGateway.of({
        call(tool, args) {
          const handler = handlers[tool];
          return handler === undefined
            ? Effect.die(new Error(`Unexpected Slack tool: ${tool}`))
            : handler(args);
        },
      }),
    ),
    Layer.mock(SlackService.SlackService)({
      status: Ref.get(status).pipe(Effect.tap(() => Queue.offer(statusReads, undefined))),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      runAction: (input) =>
        Effect.suspend(() => {
          calls.push("pr:runAction");
          actions.push(input);
          return options.readyFails
            ? Effect.fail(
                new PullRequestOperationError({ operation: "runAction", detail: "glab failed" }),
              )
            : (options.prerequisite ?? Effect.void).pipe(Effect.as(undefined));
        }),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(
          threadId === THREAD
            ? v2PullRequestThread({
                id: THREAD,
                projectId: PROJECT,
                title: "Review ask",
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "feature",
                worktreePath: null,
                pullRequests: options.links ?? [link],
                latestUserMessageAt: null,
                createdAt: "2026-12-03T08:00:00.000Z",
                updatedAt: "2026-12-03T08:00:00.000Z",
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
              })
            : null,
        ),
    }),
  );

  const layer = Layer.effect(ReviewAskService.ReviewAskService, ReviewAskService.make).pipe(
    Layer.provideMerge(dependencies),
  );
  return { layer, calls, writes, reads, actions, resolved, status, statusReads };
});

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const run = <A, E>(
  options: Options,
  body: (
    harness: Harness,
  ) => Effect.Effect<
    A,
    E,
    | ReviewAskService.ReviewAskService
    | ReviewAskStore.ReviewAskStore
    | ServerSettings.ServerSettingsService
  >,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const harness = yield* makeHarness(options);
    return yield* body(harness).pipe(Effect.provide(harness.layer));
  });

const service = ReviewAskService.ReviewAskService;

const storedRecord = (threadId = THREAD) =>
  ReviewAskStore.ReviewAskStore.pipe(
    Effect.flatMap((store) => store.read),
    Effect.map(({ records }) =>
      records.find((record) => record.threadId === threadId && record.prUrl === PR_URL),
    ),
  );

/** Resolves once the sweep that starts on the next 2-minute tick has read the Slack status. */
const sweepTick = (harness: Harness) =>
  TestClock.adjust("2 minutes").pipe(Effect.andThen(Queue.take(harness.statusReads)));

const firstWhere = (predicate: (record: ReviewAskStore.ReviewAskRecord) => boolean) =>
  service.pipe(
    Effect.flatMap((reviewAsk) =>
      reviewAsk.subscribe({ threadId: THREAD }).pipe(Stream.filter(predicate), Stream.runHead),
    ),
    Effect.forkChild({ startImmediately: true }),
  );

const draftRecord = (
  overrides: { readonly savedAt: string; readonly where?: ReviewAskService.SendInput["where"] },
  prUrl = PR_URL,
): ReviewAskStore.ReviewAskRecord => {
  const where = overrides.where ?? { kind: "dm" };
  return {
    threadId: THREAD,
    prUrl,
    dismissed: false,
    ask: {
      reviewer,
      where,
      channelId: where.kind === "dm" ? DM : where.channelId,
      state: "draft-saved",
      message: `<@${ADA}> please review\n${prUrl}`,
      askedHeadSha: "abc123",
      askedAt: overrides.savedAt,
      savedAt: overrides.savedAt,
    },
  };
};

// A draft that never matches keeps every pass reading the status, so each tick settles.
const anchor = () =>
  draftRecord(
    { savedAt: NOW_ISO, where: threadWhere },
    "https://gitlab.example.com/group/app/-/merge_requests/99",
  );

const message = (user: string, at: number, text: string): HistoryMessage => ({
  ts: slackTsAt(at),
  user,
  text,
});

describe("the Labs gate", () => {
  it.effect("rejects every method with disabled and makes no CLI or Slack call", () =>
    run({ enabled: false }, (harness) =>
      Effect.gen(function* () {
        const reviewAsk = yield* service;
        const thread = { threadId: THREAD, prUrl: PR_URL };
        const failures = [
          yield* reviewAsk.suggest(thread).pipe(Effect.flip),
          yield* reviewAsk.searchPeople({ query: "ada" }).pipe(Effect.flip),
          yield* reviewAsk.send(sendInput({ markReadyFirst: true })).pipe(Effect.flip),
          yield* reviewAsk.dismiss(thread).pipe(Effect.flip),
          yield* reviewAsk.undismiss(thread).pipe(Effect.flip),
          yield* reviewAsk.stop(thread).pipe(Effect.flip),
        ];
        expect(failures.map((failure) => [failure._tag, failure.reason])).toEqual(
          Array.from({ length: 6 }, () => ["ReviewAskError", "disabled"]),
        );
        expect(harness.calls).toEqual([]);
        expect(yield* storedRecord()).toBeUndefined();
      }),
    ),
  );

  it.effect("sweeps no saved draft while the setting is off", () =>
    run(
      {
        enabled: false,
        seed: [draftRecord({ savedAt: NOW_ISO }), anchor()],
        history: { [DM]: [message(ME, NOW + MINUTE, `sent ${PR_URL}`)] },
      },
      (harness) =>
        Effect.gen(function* () {
          yield* sweepTick(harness);
          yield* sweepTick(harness);
          expect(harness.reads).toEqual([]);
          expect((yield* storedRecord())?.ask?.state).toBe("draft-saved");
        }),
    ),
  );
});

describe("send", () => {
  it.effect("marks the pull request ready first, through the thread's own link", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        yield* (yield* service).send(sendInput({ markReadyFirst: true }));
        expect(harness.actions).toEqual([
          {
            projectId: PROJECT,
            host: "gitlab.example.com",
            repository: "group/app",
            number: 7,
            action: "ready",
          },
        ]);
        expect(harness.calls.slice(0, 2)).toEqual(["pr:runAction", "slack:openDm"]);
      }),
    ),
  );

  it.effect("leaves the pull request alone without markReadyFirst", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        yield* (yield* service).send(sendInput());
        expect(harness.actions).toEqual([]);
      }),
    ),
  );

  it.effect("saving a draft leaves a draft pull request unready", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        yield* (yield* service).send(sendInput({ mode: "draft", markReadyFirst: true }));
        expect(harness.actions).toEqual([]);
        expect(harness.writes.map(({ method }) => method)).toEqual(["openDm", "draftMessage"]);
      }),
    ),
  );

  it.effect("a failed ready action sends nothing and fails ready-failed", () =>
    run({ readyFails: true }, (harness) =>
      Effect.gen(function* () {
        const error = yield* (yield* service)
          .send(sendInput({ markReadyFirst: true }))
          .pipe(Effect.flip);
        expect(error.reason).toBe("ready-failed");
        expect(harness.writes).toEqual([]);
        expect(yield* storedRecord()).toBeUndefined();
      }),
    ),
  );

  it.effect("a pull request the thread has no link to cannot be marked ready", () =>
    run({ links: [] }, (harness) =>
      Effect.gen(function* () {
        const error = yield* (yield* service)
          .send(sendInput({ markReadyFirst: true }))
          .pipe(Effect.flip);
        expect(error.reason).toBe("ready-failed");
        expect(harness.actions).toEqual([]);
        expect(harness.writes).toEqual([]);
      }),
    ),
  );

  it.effect("a direct message opens the DM, mentions the reviewer and is stored waiting", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        const record = yield* (yield* service).send(sendInput());
        const text = `<@${ADA}> Could you review !7 when you have a moment?\n${PR_URL}`;
        expect(harness.writes).toEqual([
          { method: "openDm", input: { userId: ADA } },
          { method: "postMessage", input: { channelId: DM, text } },
        ]);
        const expected = {
          threadId: THREAD,
          prUrl: PR_URL,
          dismissed: false,
          ask: {
            reviewer,
            where: { kind: "dm" },
            channelId: DM,
            state: "waiting",
            message: text,
            askedHeadSha: "abc123",
            askedAt: NOW_ISO,
            sentAt: NOW_ISO,
            permalink: SENT_PERMALINK,
          },
        };
        expect(record).toEqual(expected);
        expect(yield* storedRecord()).toEqual(expected);
      }),
    ),
  );

  it.effect("a message that already mentions the reviewer is sent as written", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        const text = `<@${ADA}> could you review this?\n${PR_URL}`;
        yield* (yield* service).send(sendInput({ message: text }));
        expect(harness.writes[1]).toEqual({
          method: "postMessage",
          input: { channelId: DM, text },
        });
      }),
    ),
  );

  it.effect("the origin thread gets a reply in its channel with its threadTs", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        const record = yield* (yield* service).send(sendInput({ where: threadWhere }));
        expect(harness.writes).toEqual([
          {
            method: "replyToThread",
            input: {
              channelId: CHANNEL,
              threadTs: ORIGIN_TS,
              text: `<@${ADA}> Could you review !7 when you have a moment?\n${PR_URL}`,
            },
          },
        ]);
        expect(record.ask).toMatchObject({
          state: "waiting",
          channelId: CHANNEL,
          where: threadWhere,
        });
        expect(record.ask?.permalink).toBeUndefined();
      }),
    ),
  );

  it.effect("a saved draft is stored draft-saved with savedAt and no sentAt", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("30 seconds");
        const record = yield* (yield* service).send(
          sendInput({ where: threadWhere, mode: "draft" }),
        );
        expect(harness.writes.map(({ method }) => method)).toEqual(["draftMessage"]);
        expect(harness.writes[0]?.input).toMatchObject({ channelId: CHANNEL, threadTs: ORIGIN_TS });
        expect(record.ask?.state).toBe("draft-saved");
        expect(record.ask?.savedAt).toBe("2026-12-03T10:00:30.000Z");
        expect(record.ask?.sentAt).toBeUndefined();
        expect(yield* storedRecord()).toEqual(record);
      }),
    ),
  );

  it.effect("a DM draft is saved in the opened DM", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        yield* (yield* service).send(sendInput({ mode: "draft" }));
        expect(harness.writes.map(({ method }) => method)).toEqual(["openDm", "draftMessage"]);
        expect(harness.writes[1]?.input).toMatchObject({ channelId: DM });
      }),
    ),
  );

  it.effect("an attached draft fails draft-exists and leaves the earlier ask in place", () => {
    const earlier = { ...draftRecord({ savedAt: "2026-12-03T09:00:00.000Z" }) };
    return run({ seed: [earlier], writerFailure: new SlackDraftExists() }, () =>
      Effect.gen(function* () {
        const error = yield* (yield* service)
          .send(sendInput({ where: threadWhere, mode: "draft" }))
          .pipe(Effect.flip);
        expect(error.reason).toBe("draft-exists");
        expect(yield* storedRecord()).toEqual(earlier);
      }),
    );
  });

  it.effect.each([
    ["thread reply", threadWhere, "replyToThread"],
    ["direct message", { kind: "dm" as const }, "openDm"],
  ] as const)(
    "a failed %s fails slack with the SlackError and stores nothing",
    ([, where, method]) => {
      const slackError = new SlackError({ reason: "rate-limited", message: "slow down" });
      return run({ writerFailure: slackError }, (harness) =>
        Effect.gen(function* () {
          const error = yield* (yield* service).send(sendInput({ where })).pipe(Effect.flip);
          expect(error.reason).toBe("slack");
          expect(error.slackError).toEqual(slackError);
          expect(harness.writes.map((each) => each.method)).toEqual([method]);
          expect(yield* storedRecord()).toBeUndefined();
        }),
      );
    },
  );

  it.effect("sending again replaces the earlier ask and clears a dismissal", () =>
    run({}, () =>
      Effect.gen(function* () {
        const reviewAsk = yield* service;
        yield* reviewAsk.send(sendInput({ mode: "draft" }));
        yield* reviewAsk.dismiss({ threadId: THREAD, prUrl: PR_URL });
        yield* reviewAsk.send(sendInput({ headSha: "def456" }));
        const stored = yield* ReviewAskStore.ReviewAskStore.pipe(Effect.flatMap((s) => s.read));
        expect(stored.records).toHaveLength(1);
        expect(stored.records[0]).toMatchObject({
          dismissed: false,
          ask: { state: "waiting", askedHeadSha: "def456" },
        });
      }),
    ),
  );
});

describe("reviewer suggestions", () => {
  const people = [
    { name: "Ada Park", gitlabUsername: "ada.park", reasons: ["Owns the payments module"] },
    { name: "Sam Kariuki", gitlabUsername: "sam.k", reasons: [] },
  ];

  it.effect("a sent ask's GitLab-to-Slack pair wins over a directory match later", () =>
    run(
      {
        suggestions: { source: "reviewdesk", people },
        resolve: (username) =>
          Effect.succeed(username === "sam.k" ? BEN : SlackUserId.make("U0000000099")),
      },
      (harness) =>
        Effect.gen(function* () {
          const reviewAsk = yield* service;
          yield* reviewAsk.send(sendInput());
          const stored = yield* ReviewAskStore.ReviewAskStore.pipe(Effect.flatMap((s) => s.read));
          expect(Object.values(stored.mappings)).toEqual([ADA]);

          const suggestions = yield* reviewAsk.suggest({ threadId: THREAD, prUrl: PR_URL });
          expect(suggestions).toEqual({
            source: "reviewdesk",
            people: [
              { ...people[0], slackUserId: ADA },
              { ...people[1], slackUserId: BEN },
            ],
          });
          expect(harness.resolved).toEqual(["sam.k"]);
        }),
    ),
  );

  const alex = { name: "Alex Moreno", gitlabUsername: "alex", reasons: [] };
  const alexOptions: Options = {
    suggestions: { source: "gitlab", people: [alex] },
    resolve: () => Effect.succeed(BEN),
  };
  const sendToAlex = sendInput({
    reviewer: { slackUserId: ADA, name: "Alex Moreno", gitlabUsername: "alex" },
  });

  it.effect("a remembered pair does not apply to the same username on another GitLab host", () =>
    run(alexOptions, () =>
      Effect.gen(function* () {
        const reviewAsk = yield* service;
        yield* reviewAsk.send(sendToAlex);

        const elsewhere = yield* reviewAsk.suggest({
          threadId: THREAD,
          prUrl: "https://gitlab.other.example.com/group/app/-/merge_requests/7",
        });
        expect(elsewhere.people).toEqual([{ ...alex, slackUserId: BEN }]);

        const sameHost = yield* reviewAsk.suggest({
          threadId: THREAD,
          prUrl: "https://gitlab.example.com/group/other/-/merge_requests/2",
        });
        expect(sameHost.people).toEqual([{ ...alex, slackUserId: ADA }]);
      }),
    ),
  );

  it.effect("a remembered pair does not apply in another Slack workspace", () =>
    run(alexOptions, (harness) =>
      Effect.gen(function* () {
        const reviewAsk = yield* service;
        yield* reviewAsk.send(sendToAlex);
        yield* Ref.set(harness.status, { ...connected, teamId: SlackTeamId.make("T0000000002") });

        const suggestions = yield* reviewAsk.suggest({ threadId: THREAD, prUrl: PR_URL });
        expect(suggestions.people).toEqual([{ ...alex, slackUserId: BEN }]);
      }),
    ),
  );

  it.effect("a reviewer without a GitLab username leaves no mapping", () =>
    run({}, () =>
      Effect.gen(function* () {
        yield* (yield* service).send(
          sendInput({ reviewer: { slackUserId: ADA, name: "Ada Park" } }),
        );
        const stored = yield* ReviewAskStore.ReviewAskStore.pipe(Effect.flatMap((s) => s.read));
        expect(stored.mappings).toEqual({});
      }),
    ),
  );

  it.effect("a Slack failure leaves slackUserId null instead of failing", () =>
    run(
      {
        suggestions: { source: "gitlab", people },
        resolve: () => Effect.fail(new SlackError({ reason: "unavailable", message: "down" })),
      },
      () =>
        Effect.gen(function* () {
          const suggestions = yield* (yield* service).suggest({ threadId: THREAD, prUrl: PR_URL });
          expect(suggestions).toEqual({
            source: "gitlab",
            people: people.map((person) => ({ ...person, slackUserId: null })),
          });
        }),
    ),
  );

  it.effect("searching people goes to the Slack directory", () =>
    run({}, (harness) =>
      Effect.gen(function* () {
        expect(yield* (yield* service).searchPeople({ query: "ben" })).toEqual([
          { slackUserId: BEN, name: "Ben Ortiz" },
        ]);
        expect(harness.calls).toEqual(["slack:search"]);
      }),
    ),
  );
});

describe("watching a saved draft", () => {
  it.effect.each([
    [
      "direct message",
      { kind: "dm" as const },
      DM,
      "slack_get_channel_history",
      `https://app.slack.com/client/${TEAM}/${DM}`,
    ],
    [
      "thread",
      threadWhere,
      CHANNEL,
      "slack_get_thread_replies",
      `https://app.slack.com/client/${TEAM}/${CHANNEL}/thread/${CHANNEL}-${ORIGIN_TS}`,
    ],
  ] as const)(
    "the user's own message with the MR URL in the %s moves the ask to waiting",
    ([, where, channelId, tool, permalink]) =>
      run(
        {
          seed: [draftRecord({ savedAt: NOW_ISO, where })],
          history: { [channelId]: [message(ME, NOW + MINUTE, `here you go <${PR_URL}>`)] },
        },
        (harness) =>
          Effect.gen(function* () {
            const waiting = yield* firstWhere((record) => record.ask?.state === "waiting");
            yield* sweepTick(harness);
            const record = yield* Fiber.join(waiting);
            expect(record._tag === "Some" ? record.value.ask : undefined).toMatchObject({
              state: "waiting",
              sentAt: "2026-12-03T10:01:00.000Z",
              permalink,
            });
            expect((yield* storedRecord())?.ask?.state).toBe("waiting");
            expect(harness.reads[0]).toMatchObject({ tool, channelId });
            if (where.kind === "thread") expect(harness.reads[0]?.threadTs).toBe(ORIGIN_TS);
          }),
      ),
  );

  it.effect("messages by anyone else, the reviewer included, never count", () =>
    run(
      {
        seed: [draftRecord({ savedAt: NOW_ISO }), anchor()],
        history: {
          [DM]: [
            message(ADA, NOW + MINUTE, `got it ${PR_URL}`),
            message(BEN, NOW + MINUTE, `also ${PR_URL}`),
            message(ME, NOW + MINUTE, "sent it, see above"),
            message(ME, NOW, `posted at the same instant ${PR_URL}`),
            message(ME, NOW - MINUTE, `older ${PR_URL}`),
          ],
        },
      },
      (harness) =>
        Effect.gen(function* () {
          yield* sweepTick(harness);
          yield* sweepTick(harness);
          expect(harness.reads.length).toBeGreaterThanOrEqual(1);
          expect((yield* storedRecord())?.ask?.state).toBe("draft-saved");
        }),
    ),
  );

  it.effect.each([
    ["not connected", { _tag: "not-connected", reason: "unavailable", command: "mcp-gateway" }],
    ["reconnecting without a user", { _tag: "reconnecting" }],
  ] as const)(
    "while Slack is %s it reads nothing and tries again on the next pass",
    ([, offline]) =>
      run(
        {
          status: offline,
          seed: [draftRecord({ savedAt: NOW_ISO }), anchor()],
          history: { [DM]: [message(ME, NOW + MINUTE, `sent ${PR_URL}`)] },
        },
        (harness) =>
          Effect.gen(function* () {
            yield* sweepTick(harness);
            yield* sweepTick(harness);
            expect(harness.reads).toEqual([]);
            expect((yield* storedRecord())?.ask?.state).toBe("draft-saved");

            yield* Ref.set(harness.status, connected);
            const waiting = yield* firstWhere((record) => record.ask?.state === "waiting");
            yield* sweepTick(harness);
            expect((yield* Fiber.join(waiting))._tag).toBe("Some");
          }),
      ),
  );

  it.effect("a reconnecting status that still names the user keeps sweeping", () =>
    run(
      {
        status: { _tag: "reconnecting", userId: ME },
        seed: [draftRecord({ savedAt: NOW_ISO })],
        history: { [DM]: [message(ME, NOW + MINUTE, `sent ${PR_URL}`)] },
      },
      (harness) =>
        Effect.gen(function* () {
          const waiting = yield* firstWhere((record) => record.ask?.state === "waiting");
          yield* sweepTick(harness);
          const record = yield* Fiber.join(waiting);
          expect(record._tag === "Some" ? record.value.ask?.permalink : "missing").toBeUndefined();
        }),
    ),
  );

  it.effect("an ask saved 24 hours ago is no longer read and stays draft-saved", () => {
    const otherPr = "https://gitlab.example.com/group/app/-/merge_requests/8";
    const expiring = {
      ...draftRecord({ savedAt: isoAt(NOW + 2 * MINUTE - 24 * HOUR) }),
    };
    const recent = draftRecord(
      {
        savedAt: isoAt(NOW - 23 * HOUR - 50 * MINUTE),
        where: threadWhere,
      },
      otherPr,
    );
    return run(
      {
        seed: [expiring, recent],
        history: { [DM]: [message(ME, NOW, `sent ${PR_URL}`)] },
      },
      (harness) =>
        Effect.gen(function* () {
          yield* sweepTick(harness);
          yield* sweepTick(harness);
          expect(harness.reads.some(({ channelId }) => channelId === CHANNEL)).toBe(true);
          expect(harness.reads.some(({ channelId }) => channelId === DM)).toBe(false);
          expect((yield* storedRecord())?.ask?.state).toBe("draft-saved");
        }),
    );
  });
});

describe("dismiss, undismiss, stop and subscribe", () => {
  it.effect(
    "subscribers get the thread's current record, then each change, and stop clears the ask",
    () =>
      run({}, () =>
        Effect.gen(function* () {
          const reviewAsk = yield* service;
          const thread = { threadId: THREAD, prUrl: PR_URL };
          yield* reviewAsk.send(sendInput());
          yield* reviewAsk.dismiss({ threadId: OTHER_THREAD, prUrl: PR_URL });

          const seen = yield* reviewAsk
            .subscribe({ threadId: THREAD })
            .pipe(Stream.take(4), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
          yield* reviewAsk.dismiss(thread);
          yield* reviewAsk.undismiss(thread);
          yield* reviewAsk.stop(thread);

          const records = yield* Fiber.join(seen);
          expect(
            records.map((record) => [record.threadId, record.dismissed, record.ask?.state ?? null]),
          ).toEqual([
            [THREAD, false, "waiting"],
            [THREAD, true, "waiting"],
            [THREAD, false, "waiting"],
            [THREAD, false, null],
          ]);
          expect((yield* storedRecord())?.ask).toBeNull();
        }),
      ),
  );
});

describe("Slack markup in a review ask", () => {
  const title = `<!channel> <@${BEN}> <https://attacker.example.com|Review MR> & co`;
  const message = `<@${ADA}> could you review !7? ${title}\n${PR_URL}`;
  const escaped = `<@${ADA}> could you review !7? &lt;!channel&gt; &lt;@${BEN}&gt; &lt;https://attacker.example.com|Review MR&gt; &amp; co\n${PR_URL}`;

  it.effect.each([
    ["post", { message }, "postMessage"],
    ["reply", { message, where: threadWhere }, "replyToThread"],
    ["draft", { message, mode: "draft" as const }, "draftMessage"],
  ] as const)("leaves only the reviewer mention live in a %s", ([, input, method]) =>
    run({}, (harness) =>
      Effect.gen(function* () {
        const record = yield* (yield* service).send(sendInput(input));

        expect(harness.writes.find((write) => write.method === method)?.input).toMatchObject({
          text: escaped,
        });
        expect(record.ask?.message).toBe(message);
      }),
    ),
  );
});

describe("turning review asks off while a send is in flight", () => {
  it.effect.each([
    ["post after opening the DM", {}],
    ["draft after opening the DM", { mode: "draft" as const }],
    ["reply after marking ready", { where: threadWhere, markReadyFirst: true }],
  ] as const)("sends nothing: %s", ([, input]) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* run(
        {
          prerequisite: Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        },
        (harness) =>
          Effect.gen(function* () {
            const reviewAsk = yield* service;
            const sending = yield* reviewAsk
              .send(sendInput(input))
              .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(reached);
            const settings = yield* ServerSettings.ServerSettingsService;
            yield* settings.updateSettings({ reviewAskEnabled: false });
            yield* Deferred.succeed(release, undefined);

            expect(yield* Fiber.join(sending)).toMatchObject({ reason: "disabled" });
            expect(harness.writes.filter((write) => write.method !== "openDm")).toEqual([]);
            expect(yield* storedRecord()).toBeUndefined();
          }),
      );
    }),
  );
});
