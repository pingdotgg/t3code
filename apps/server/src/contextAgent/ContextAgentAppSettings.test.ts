import { assert, it } from "@effect/vitest";
import {
  type ContextAgentAppSettingsUpdate,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettingsService from "../serverSettings.ts";
import { ContextAgentAppSettings, layer } from "./ContextAgentAppSettings.ts";

const WORK = ProviderInstanceId.make("contextAgentWork");

const settingsWith = (providerInstances: ServerSettings["providerInstances"]): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances,
});

const workInstance = {
  [WORK]: {
    driver: ProviderDriverKind.make("contextAgent"),
    config: { appUrl: "http://127.0.0.1:5190" },
  },
};

const NO_MODEL = { model: null };

/** The memory and tool settings of an app that has imported nothing, has no Kagi key and makes no images. */
const PART_ANSWERS: Readonly<Record<string, object>> = {
  "/api/settings/conversation": { summaryStartPercent: 25 },
  "/api/settings/recall": { crossProjectRecall: false, externalAgentMemory: false },
  "/api/settings/embedding": {
    choice: "auto",
    running: { _tag: "other" },
    next: "gpu",
    gpu: { _tag: "unchecked" },
    unindexed: 0,
    maintenance: {
      version: 3,
      status: "pending",
      scanned: 0,
      repairedEdges: 0,
      suppressedEdges: 0,
      retiredTopics: 0,
      error: null,
    },
  },
  "/api/settings/model-downloads": [],
  "/api/settings/interpretation": { failed: 0 },
  "/api/settings/imports": {
    enabled: false,
    interpret: false,
    sources: [],
    unplaced: [],
    failures: [],
    unindexed: 0,
    activity: null,
    watch: null,
  },
  "/api/settings/kagi": { keyRegistered: false, enabled: false },
  "/api/settings/image": {
    imageGenerationEnabled: false,
    crossProviderMediaConsent: { version: 1, pairs: {} },
  },
};

/** Apps answering by their address: each runs its own number of cards at once. */
const makeApps = Effect.sync(() => {
  const concurrency: Record<string, number> = { "127.0.0.1:5173": 2, "127.0.0.1:5190": 6 };
  const sent: Array<string> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const answer = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (url.pathname === "/api/events")
        // An app that announces nothing: every read here comes from opening or a command.
        return HttpClientResponse.fromWeb(
          request,
          new Response(new ReadableStream<Uint8Array>(), { status: 200 }),
        );
      if (request.method === "POST") {
        sent.push(`${url.host}${url.pathname}`);
        const text =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        concurrency[url.host] = JSON.parse(text).concurrency;
        return answer({});
      }
      switch (url.pathname) {
        case "/api/settings/kanban":
          return answer({
            configured: concurrency[url.host],
            effective: concurrency[url.host],
            projectOrder: [],
            roleModels: { planner: null, executor: null, verifier: null },
          });
        case "/api/settings/skill-router":
        case "/api/settings/improvement-model":
          return answer(NO_MODEL);
        case "/api/projects":
          return answer([]);
        case "/api/settings/improvements":
          return answer({ state: { _tag: "idle" }, scan: null });
        default: {
          const part = PART_ANSWERS[url.pathname];
          return part === undefined ? answer({ error: "not_found" }, 404) : answer(part);
        }
      }
    }),
  );
  return { client, sent };
});

const concurrency = (update: ContextAgentAppSettingsUpdate) =>
  update._tag === "Available" ? update.settings.goals.concurrency : update._tag;

/** Server settings that start empty and change as the test saves them. */
const makeSettings = Effect.gen(function* () {
  const current = yield* Ref.make(settingsWith({}));
  const changes = yield* Queue.unbounded<ServerSettings>();
  const save = (settings: ServerSettings) =>
    Effect.andThen(Ref.set(current, settings), Queue.offer(changes, settings));
  return { current, changes, save };
});

const appSettingsLayer = (
  client: HttpClient.HttpClient,
  settings: Effect.Success<typeof makeSettings>,
) =>
  layer.pipe(
    Layer.provide(
      Layer.mock(ServerSettingsService.ServerSettingsService)({
        getSettings: Ref.get(settings.current),
        subscribeChanges: Effect.succeed(Stream.fromQueue(settings.changes)),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );

// Live: the service waits a moment to gather a burst of the app's changes before reading.
it.live("follows the instance's app, and a command's change reaches the open views", () =>
  Effect.gen(function* () {
    const apps = yield* makeApps;
    const settings = yield* makeSettings;
    yield* Effect.gen(function* () {
      const appSettings = yield* ContextAgentAppSettings;
      const seen = yield* Queue.unbounded<ContextAgentAppSettingsUpdate>();
      yield* appSettings.subscribe(WORK).pipe(
        Stream.runForEach((update) => Queue.offer(seen, update)),
        Effect.forkScoped,
      );
      assert.strictEqual((yield* Queue.take(seen))._tag, "UnknownInstance");
      yield* settings.save(settingsWith(workInstance));
      assert.strictEqual(concurrency(yield* Queue.take(seen)), 6);

      yield* appSettings.command({
        instanceId: WORK,
        command: { _tag: "SetConcurrency", concurrency: 3 },
      });
      assert.strictEqual(concurrency(yield* Queue.take(seen)), 3);
      assert.deepEqual(apps.sent, ["127.0.0.1:5190/api/settings/kanban"]);

      const unknown = yield* appSettings
        .command({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          command: { _tag: "SetConcurrency", concurrency: null },
        })
        .pipe(Effect.flip);
      assert.strictEqual(unknown.reason, "unknown_instance");
      assert.lengthOf(apps.sent, 1);
    }).pipe(Effect.provide(appSettingsLayer(apps.client, settings)), Effect.scoped);
  }),
);

it.effect("reads improvements from the instance's app and starts its scan there", () =>
  Effect.gen(function* () {
    const apps = yield* makeApps;
    const settings = yield* makeSettings;
    yield* settings.save(settingsWith(workInstance));
    yield* Effect.gen(function* () {
      const appSettings = yield* ContextAgentAppSettings;
      assert.deepEqual(yield* appSettings.readImprovements({ instanceId: WORK }), {
        _tag: "Read",
        state: { _tag: "Idle" },
        scan: null,
      });
      yield* appSettings.improvementScan({ instanceId: WORK, command: { _tag: "Start" } });
      assert.deepEqual(apps.sent, ["127.0.0.1:5190/api/settings/improvements"]);

      const unknown = yield* appSettings
        .readImprovements({ instanceId: ProviderInstanceId.make("claudeAgent") })
        .pipe(Effect.flip);
      assert.strictEqual(unknown.reason, "unknown_instance");
    }).pipe(Effect.provide(appSettingsLayer(apps.client, settings)), Effect.scoped);
  }),
);
