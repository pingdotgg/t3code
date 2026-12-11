import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  applySlackStreamEvent,
  SlackChannelId,
  SlackError,
  SlackTs,
  type ServerSettings,
  type ServerSettingsPatch,
  type SlackActivityState,
  type SlackListTab,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SlackActivity from "./SlackActivity.ts";
import * as SlackDirectory from "./SlackDirectory.ts";
import {
  SlackGateway,
  type SlackReadTool,
  type SlackToolArgs,
  type SlackToolResponse,
} from "./SlackGateway.ts";
import { layer, SLACK_FIXTURE_ENV } from "./SlackLayer.ts";
import * as SlackLocalState from "./SlackLocalState.ts";
import * as SlackReads from "./SlackReads.ts";
import * as SlackSearchBudget from "./SlackSearchBudget.ts";
import * as SlackService from "./SlackService.ts";
import * as SlackStore from "./SlackStore.ts";
import * as SlackWriter from "./SlackWriter.ts";

const connected = { _tag: "connected", userId: "U0000000001", teamId: "T0000000001" };
const missingTool = { _tag: "not-connected", reason: "missing-tool", command: "mcp-gateway" };

const missingExecutable: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: input.command,
      argumentCount: input.args?.length ?? 0,
      cause: PlatformError.systemError({
        _tag: "NotFound",
        module: "ChildProcess",
        method: "spawn",
      }),
    }),
  );

function setup(
  options: {
    readonly fixture?: string | undefined;
    readonly dev?: boolean;
    readonly run?: ProcessRunner.ProcessRunner["Service"]["run"];
    readonly http?: HttpClient.HttpClient;
  } = {},
) {
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-slack-layer-" });
  const serverConfig = options.dev
    ? Layer.effect(
        ServerConfig.ServerConfig,
        ServerConfig.ServerConfig.pipe(
          Effect.map((value) => ({ ...value, devUrl: new URL("http://localhost:5173") })),
        ),
      ).pipe(Layer.provide(config))
    : config;
  const testContext = Layer.merge(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown(
        options.fixture === undefined ? {} : { [SLACK_FIXTURE_ENV]: options.fixture },
      ),
    ),
    Logger.layer(
      [
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Info") logs.push(String(message));
          if (logLevel === "Warn") warnings.push(String(message));
        }),
      ],
      { mergeWithExisting: false },
    ),
  );
  const dependencies = Layer.mergeAll(
    serverConfig,
    SqlitePersistence.layerMemory,
    Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) =>
        Effect.sync(() => calls.push(input)).pipe(
          Effect.andThen(() => (options.run ?? missingExecutable)(input)),
        ),
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      options.http ?? HttpClient.make(() => Effect.die("Unexpected Slack HTTP request")),
    ),
  );
  const slackLayer = layer.pipe(Layer.provide(dependencies), Layer.provide(testContext));
  return {
    calls,
    logs,
    warnings,
    open: Layer.build(slackLayer.pipe(Layer.provide(ServerSettingsService.layerTest()))).pipe(
      Effect.map(Context.get(SlackService.SlackService)),
    ),
    openWithSettings: Layer.build(slackLayer).pipe(
      Effect.map(Context.get(SlackService.SlackService)),
    ),
    openWriterWithSettings: Layer.build(slackLayer).pipe(
      Effect.map(Context.get(SlackWriter.SlackWriter)),
    ),
    openContext: Layer.build(slackLayer.pipe(Layer.provide(ServerSettingsService.layerTest()))),
  };
}

const firstSnapshot = (slack: SlackService.SlackService["Service"]) =>
  slack.subscribe.pipe(Stream.runHead, Effect.map(Option.getOrThrow));

const watchableSettings = Effect.gen(function* () {
  const settings = yield* ServerSettingsService.pipe(
    Effect.provide(ServerSettingsService.layerTest({ slack: { command: "original-gateway" } })),
  );
  const changes = yield* PubSub.unbounded<{
    readonly value: ServerSettings;
    readonly consumed: Deferred.Deferred<void>;
  }>();
  const publish = Effect.fn("SlackLayerTest.publishSettings")(function* (
    patch: ServerSettingsPatch,
  ) {
    const value = yield* settings.updateSettings(patch);
    const consumed = yield* Deferred.make<void>();
    yield* PubSub.publish(changes, { value, consumed });
    return Deferred.await(consumed);
  });
  return {
    publish,
    service: ServerSettingsService.of({
      ...settings,
      subscribeChanges: PubSub.subscribe(changes).pipe(
        Effect.map((subscription) =>
          Stream.fromSubscription(subscription).pipe(
            Stream.flatMap(({ value, consumed }) =>
              Stream.make(value).pipe(
                Stream.concat(Stream.fromEffectDrain(Deferred.succeed(consumed, undefined))),
              ),
            ),
          ),
        ),
      ),
    }),
  };
});

type Service = SlackService.SlackService["Service"];

const idle = { _tag: "not-connected", reason: "missing-tool", command: "mcp-gateway" } as const;

const stubActivity = (overrides: Partial<SlackActivity.SlackActivity["Service"]> = {}) =>
  SlackActivity.SlackActivity.of({
    status: Effect.succeed(idle),
    events: Stream.empty,
    invalidations: Stream.empty,
    identity: Stream.empty,
    restart: Effect.succeed(idle),
    markSeen: () => Effect.void,
    markUnseen: () => Effect.void,
    dismiss: () => Effect.void,
    undismiss: () => Effect.void,
    ...overrides,
  });

const dispatching = Effect.gen(function* () {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const failing =
    (name: string) =>
    (...args: ReadonlyArray<unknown>) =>
      Effect.sync(() => calls.push([name, ...args])).pipe(
        Effect.andThen(Effect.fail(new SlackError({ reason: "failed", message: name }))),
      );
  const slack = yield* SlackService.make.pipe(
    Effect.provideService(
      SlackReads.SlackReads,
      SlackReads.SlackReads.of({
        listConversations: failing("reads.listConversations"),
        search: failing("reads.search"),
        readConversation: failing("reads.readConversation"),
        readThread: failing("reads.readThread"),
        invalidate: () => Effect.void,
        setIdentity: () => Effect.void,
      }),
    ),
    Effect.provideService(
      SlackActivity.SlackActivity,
      stubActivity({
        markSeen: failing("activity.markSeen"),
        markUnseen: failing("activity.markUnseen"),
        dismiss: failing("activity.dismiss"),
        undismiss: failing("activity.undismiss"),
      }),
    ),
  );
  return { calls, slack };
});

const dispatch = (
  name: string,
  call: (slack: Service) => Effect.Effect<unknown, SlackError>,
  ...args: ReadonlyArray<unknown>
) => ({ name, call, args });

const channelId = SlackChannelId.make("C0000000001");
const threadTs = SlackTs.make("1700000000.000100");
const activityKey = { key: "C0000000001@1700000000.000100" };

const dispatches = [
  dispatch("reads.listConversations", (slack) => slack.listConversations({ tab: "dms" }), {
    tab: "dms",
  }),
  dispatch(
    "reads.search",
    (slack) => slack.search({ query: "pebble" }, { fullText: true }),
    { query: "pebble" },
    { fullText: true },
  ),
  dispatch("reads.readConversation", (slack) => slack.readConversation({ channelId }), {
    channelId,
  }),
  dispatch("reads.readThread", (slack) => slack.readThread({ channelId, threadTs }), {
    channelId,
    threadTs,
  }),
  dispatch("activity.markSeen", (slack) => slack.markSeen({ channelId, ts: threadTs }), {
    channelId,
    ts: threadTs,
  }),
  dispatch("activity.markUnseen", (slack) => slack.markUnseen({ channelId }), { channelId }),
  dispatch("activity.dismiss", (slack) => slack.dismiss(activityKey), activityKey),
  dispatch("activity.undismiss", (slack) => slack.undismiss(activityKey), activityKey),
];

const searchGateway = Effect.sync(() => {
  const searches: Array<unknown> = [];
  const gateway = SlackGateway.of({
    call: <T extends SlackReadTool>(tool: T, args: SlackToolArgs[T]) =>
      tool === "slack_search"
        ? Effect.sync(() => searches.push(args)).pipe(
            Effect.as({ results: { messages: [] } } as SlackToolResponse<T>),
          )
        : Effect.die(new Error(`Unexpected Slack tool: ${tool}`)),
  });
  return { gateway, searches };
});

it.layer(NodeServices.layer)("Slack layer", (it) => {
  it.effect("provides the local copy alongside the service and the writer", () =>
    Effect.gen(function* () {
      const context = yield* setup({ dev: true, fixture: "connected" }).openContext;
      const store = Context.get(context, SlackStore.SlackStore);
      expect(Option.isSome(Context.getOption(context, SlackService.SlackService))).toBe(true);
      expect(Option.isSome(Context.getOption(context, SlackWriter.SlackWriter))).toBe(true);

      yield* store.setDirectoryLoadedAt(1_700_000_000_000);
      expect(yield* store.directoryLoadedAt).toEqual(Option.some(1_700_000_000_000));
    }),
  );

  it.effect("provides the writer alongside fixture reads and uses the current command", () =>
    Effect.gen(function* () {
      const runtime = setup({
        dev: true,
        fixture: "connected",
        run: () =>
          Effect.succeed({
            code: ChildProcessSpawner.ExitCode(0),
            stdout: '{"ok":true,"ts":"1700000001.000002"}',
            stderr: "",
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
      });
      const settings = yield* ServerSettingsService.pipe(
        Effect.provide(ServerSettingsService.layerTest({ slack: { command: "original-gateway" } })),
      );
      const writer = yield* runtime.openWriterWithSettings.pipe(
        Effect.provideService(ServerSettingsService, settings),
      );
      expect(runtime.calls).toEqual([]);
      yield* settings.updateSettings({ slack: { command: "updated-gateway" } });
      expect(yield* writer.postMessage({ channelId: "C0000000001", text: "Review?" })).toEqual({
        ts: "1700000001.000002",
        permalink: null,
      });
      expect(runtime.calls.map(({ command, args }) => [command, args[1]])).toEqual([
        ["updated-gateway", "slack_post_message"],
      ]);
    }),
  );

  it.effect("serves connected fixture Activity and reads through the public service", () =>
    Effect.gen(function* () {
      const runtime = setup({ dev: true, fixture: "connected" });
      const slack = yield* runtime.open;
      const ada = SlackChannelId.make("D0000000001");
      const activity = yield* slack.subscribe.pipe(
        Stream.tap((event) =>
          Effect.sync(() => {
            if (event._tag === "snapshot") expect(event.status).toEqual(connected);
          }),
        ),
        Stream.scan((): SlackActivityState | undefined => undefined, applySlackStreamEvent),
        Stream.filter((state) => state?.rows.length === 6),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(activity?.rows.map((row) => [row.ref.channelId, row.reason])).toEqual([
        ["C0000000001", "mention"],
        ["C0000000003", "mention"],
        ["D0000000001", "dm"],
        ["G0000000001", "dm"],
        ["C0000000002", "thread"],
        ["D0000000009", "dm"],
      ]);
      expect(activity?.rows[0]).toMatchObject({ unread: false, readable: true });
      expect(activity?.rows[5]).toMatchObject({ readable: false, preview: "" });
      const conversation = yield* slack.readConversation({ channelId: ada });
      expect(conversation.messages.map(({ text }) => text)).toEqual([
        "Can you send over the first round of sketches?",
        "The pebble sketches are ready to look over.",
      ]);
      expect(conversation.permalink).toBe("https://app.slack.com/client/T0000000001/D0000000001");
      expect(yield* slack.status).toEqual(connected);
      expect(runtime.calls).toEqual([]);
      expect(runtime.logs.filter((line) => line.startsWith("Slack dev fixture"))).toEqual([
        "Slack dev fixture: connected",
      ]);
    }),
  );

  it.effect("serves the empty fixture as connected with no Activity or search hits", () =>
    Effect.gen(function* () {
      const runtime = setup({ dev: true, fixture: "empty" });
      const slack = yield* runtime.open;
      expect(yield* firstSnapshot(slack)).toEqual({
        _tag: "snapshot",
        status: connected,
        activity: [],
      });
      expect(yield* slack.search({ query: "pebble" })).toEqual({ query: "pebble", hits: [] });
      expect(runtime.calls).toEqual([]);
    }),
  );

  it.effect.each([
    ["not-connected", "missing-tool"],
    ["logged-out", "unauthenticated"],
  ] as const)("serves the %s fixture with reason %s", ([fixture, reason]) =>
    Effect.gen(function* () {
      const runtime = setup({ dev: true, fixture });
      const slack = yield* runtime.open;
      expect(yield* firstSnapshot(slack)).toEqual({
        _tag: "snapshot",
        status: { _tag: "not-connected", reason, command: "mcp-gateway" },
        activity: [],
      });
      expect(runtime.calls).toEqual([]);
    }),
  );

  it.effect("serves reads while the reconnecting fixture's live stream fails", () =>
    Effect.gen(function* () {
      const runtime = setup({ dev: true, fixture: "reconnecting" });
      const slack = yield* runtime.open;
      const dropped = yield* slack.subscribe.pipe(
        Stream.scan((): SlackActivityState | undefined => undefined, applySlackStreamEvent),
        Stream.filter(
          (state) =>
            state?.status._tag === "reconnecting" &&
            state.status.userId !== undefined &&
            state.rows.length === 6,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(dropped?.status).toEqual({
        _tag: "reconnecting",
        userId: "U0000000001",
        teamId: "T0000000001",
        retryAt: expect.stringMatching(/^1970-01-01T/),
      });
      expect(dropped?.rows.map((row) => [row.ref.channelId, row.reason])).toEqual([
        ["C0000000001", "mention"],
        ["C0000000003", "mention"],
        ["D0000000001", "dm"],
        ["G0000000001", "dm"],
        ["C0000000002", "thread"],
        ["D0000000009", "dm"],
      ]);
      const { hits } = yield* slack.search({ query: "pebble" }, { fullText: true });
      expect(hits.map(({ row, text }) => [row.ref.channelId, text])).toEqual([
        ["D0000000001", "The pebble sketches are ready to look over."],
      ]);
      expect(runtime.calls).toEqual([]);
    }),
  );

  it.effect.each([undefined, "", "unknown"])("uses the CLI in dev for config value %j", (fixture) =>
    Effect.gen(function* () {
      const runtime = setup({ dev: true, fixture });
      const slack = yield* runtime.open;
      expect(yield* firstSnapshot(slack)).toEqual({
        _tag: "snapshot",
        status: missingTool,
        activity: [],
      });
      expect(runtime.calls.map(({ command, args }) => [command, args?.[1]])).toEqual([
        ["mcp-gateway", "slack_stream_ticket"],
      ]);
      expect(runtime.warnings).toEqual(
        fixture === "unknown" ? ["Ignoring invalid T3CODE_DEV_SLACK_FIXTURE"] : [],
      );
    }),
  );

  it.effect.each(["connected", "unknown"])(
    "ignores config value %j outside dev and warns once",
    (fixture) =>
      Effect.gen(function* () {
        const runtime = setup({ fixture });
        const slack = yield* runtime.open;
        expect(yield* firstSnapshot(slack)).toEqual({
          _tag: "snapshot",
          status: missingTool,
          activity: [],
        });
        expect(yield* slack.refreshStatus).toEqual(missingTool);
        expect(runtime.calls.map(({ command }) => command)).toEqual(["mcp-gateway", "mcp-gateway"]);
        expect(runtime.logs.filter((line) => line.startsWith("Slack dev fixture"))).toEqual([]);
        expect(runtime.warnings).toEqual(["Ignoring T3CODE_DEV_SLACK_FIXTURE outside dev"]);
      }),
  );

  it.effect("uses the HTTP event source for a CLI ticket with the fixture unset", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const runtime = setup({
        run: (input) =>
          input.args?.[1] === "slack_stream_ticket"
            ? Effect.succeed({
                code: ChildProcessSpawner.ExitCode(0),
                stdout: JSON.stringify({
                  ticket: "test-ticket",
                  stream_url: "https://stream.invalid/slack",
                  user_id: "UTICKET",
                }),
                stderr: "",
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : missingExecutable(input),
        http: HttpClient.make((request) => {
          requests.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response('event: snapshot\ndata: {"user_id":"UHTTP","team_id":"THTTP"}\n\n'),
            ),
          );
        }),
      });
      const slack = yield* runtime.open;
      expect(yield* firstSnapshot(slack)).toMatchObject({
        _tag: "snapshot",
        status: { _tag: "connected", userId: "UHTTP", teamId: "THTTP" },
      });
      expect(requests).toEqual(["https://stream.invalid/slack"]);
      expect(runtime.warnings.filter((line) => line.includes(SLACK_FIXTURE_ENV))).toEqual([]);
    }),
  );

  it.effect("restarts on the first command edit, skips duplicates, and applies a reset", () =>
    Effect.gen(function* () {
      const runtime = setup();
      const settings = yield* watchableSettings;
      const slack = yield* runtime.openWithSettings.pipe(
        Effect.provideService(ServerSettingsService, settings.service),
      );
      expect(yield* firstSnapshot(slack)).toMatchObject({
        status: { ...missingTool, command: "original-gateway" },
      });
      expect(runtime.calls.map(({ command }) => command)).toEqual(["original-gateway"]);

      yield* Effect.flatten(settings.publish({ slack: { command: "new-gateway" } }));
      expect(yield* slack.status).toEqual({ ...missingTool, command: "new-gateway" });
      yield* Effect.flatten(settings.publish({ slack: { command: "new-gateway" } }));
      yield* Effect.flatten(settings.publish({ enableAgentBrowserAccess: false }));
      expect(runtime.calls.map(({ command }) => command)).toEqual([
        "original-gateway",
        "new-gateway",
      ]);

      yield* Effect.flatten(settings.publish({ slack: { command: "   " } }));
      expect(yield* slack.status).toEqual(missingTool);
      expect(runtime.calls.map(({ command, args }) => [command, args?.[1]])).toEqual([
        ["original-gateway", "slack_stream_ticket"],
        ["new-gateway", "slack_stream_ticket"],
        ["mcp-gateway", "slack_stream_ticket"],
      ]);
    }),
  );

  it.effect("processes a newer command queued during a restart", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const runtime = setup({
        run: (input) =>
          input.command === "first-edit"
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(missingExecutable(input)),
              )
            : missingExecutable(input),
      });
      const settings = yield* watchableSettings;
      const slack = yield* runtime.openWithSettings.pipe(
        Effect.provideService(ServerSettingsService, settings.service),
      );
      yield* firstSnapshot(slack);

      const first = yield* settings.publish({ slack: { command: "first-edit" } });
      yield* Deferred.await(started);
      const second = yield* settings.publish({ slack: { command: "second-edit" } });
      yield* Deferred.succeed(finish, undefined);
      yield* first;
      yield* second;
      expect(runtime.calls.map(({ command }) => command)).toEqual([
        "original-gateway",
        "first-edit",
        "second-edit",
      ]);
      expect(yield* slack.status).toEqual({ ...missingTool, command: "second-edit" });
    }),
  );

  it.effect.each(dispatches)("forwards $name to the owning service", ({ name, call, args }) =>
    Effect.gen(function* () {
      const { calls, slack } = yield* dispatching;
      const error = yield* Effect.flip(call(slack).pipe(Effect.asVoid));
      expect(error.message).toBe(name);
      expect(calls).toEqual([[name, ...args]]);
    }),
  );

  it.effect("refetches only the tabs Activity invalidates", () =>
    Effect.gen(function* () {
      const { gateway, searches } = yield* searchGateway;
      const directory = yield* SlackDirectory.make.pipe(
        Effect.provideService(SlackGateway, gateway),
      );
      const reads = yield* SlackReads.make.pipe(
        Effect.provideService(SlackGateway, gateway),
        Effect.provideService(SlackDirectory.SlackDirectory, directory),
        Effect.provideService(SlackSearchBudget.SlackSearchBudget, yield* SlackSearchBudget.make),
        Effect.provideService(
          SlackLocalState.SlackLocalState,
          yield* SlackLocalState.make.pipe(Effect.provide(KeyValueStore.layerMemory)),
        ),
      );
      const invalidations = yield* Queue.unbounded<ReadonlyArray<SlackListTab>>();
      const forwarded = yield* Queue.unbounded<ReadonlyArray<SlackListTab>>();
      const slack = yield* SlackService.make.pipe(
        Effect.provideService(
          SlackReads.SlackReads,
          SlackReads.SlackReads.of({
            ...reads,
            invalidate: (tabs) =>
              reads.invalidate(tabs).pipe(Effect.andThen(Queue.offer(forwarded, tabs))),
          }),
        ),
        Effect.provideService(
          SlackActivity.SlackActivity,
          stubActivity({ invalidations: Stream.fromQueue(invalidations) }),
        ),
      );

      yield* slack.listConversations({ tab: "dms" });
      expect(searches).toHaveLength(1);

      yield* Queue.offer(invalidations, ["threads"]);
      expect(yield* Queue.take(forwarded)).toEqual(["threads"]);
      yield* slack.listConversations({ tab: "dms" });
      expect(searches).toHaveLength(1);

      yield* Queue.offer(invalidations, ["dms"]);
      expect(yield* Queue.take(forwarded)).toEqual(["dms"]);
      yield* slack.listConversations({ tab: "dms" });
      expect(searches).toHaveLength(2);
    }),
  );
});
