import { assert, it } from "@effect/vitest";
import {
  type ContextAgentAccountsUpdate,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettingsService from "../serverSettings.ts";
import { ContextAgentAccounts, contextAgentAppUrl, layer } from "./ContextAgentAccounts.ts";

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

it("finds the app URL of a context-agent instance, its default one included", () => {
  const appUrl = (settings: ServerSettings, instanceId: string) =>
    Option.getOrNull(contextAgentAppUrl(settings, ProviderInstanceId.make(instanceId)));
  // The default instance has no entry until the user changes it.
  assert.strictEqual(appUrl(settingsWith({}), "contextAgent"), "http://127.0.0.1:5173");
  assert.strictEqual(
    appUrl(settingsWith(workInstance), "contextAgentWork"),
    "http://127.0.0.1:5190",
  );
  assert.isNull(appUrl(settingsWith({}), "contextAgentWork"));
  assert.isNull(appUrl(settingsWith({}), "claudeAgent"));
});

/** Apps answering by their address: each has one ChatGPT account the test can rename. */
const makeApps = Effect.sync(() => {
  const labels: Record<string, string> = {
    "127.0.0.1:5173": "ChatGPT 1",
    "127.0.0.1:5190": "Work",
  };
  const sent: Array<string> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const path = `${url.pathname}${url.search}`;
      const answer = (body: object, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (path === "/api/events")
        // An app that announces nothing: every read here comes from opening or a command.
        return HttpClientResponse.fromWeb(
          request,
          new Response(new ReadableStream<Uint8Array>(), { status: 200 }),
        );
      if (request.method === "POST") {
        sent.push(`${url.host}${path}`);
        const text =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        labels[url.host] = JSON.parse(text).label;
        return answer({ _tag: "subscription", profiles: [] });
      }
      switch (path) {
        case "/api/accounts?provider=openai":
          return answer({
            _tag: "subscription",
            profiles: [{ id: "p1", label: labels[url.host], selected: true }],
          });
        case "/api/accounts?provider=anthropic":
          return answer({ _tag: "subscription", profiles: [] });
        case "/api/accounts?provider=openai-compatible":
          return answer({ _tag: "compatible-endpoint", accounts: [] });
        default:
          return answer({ error: "login_required" }, 401);
      }
    }),
  );
  return { client, sent };
});

const openaiLabel = (update: ContextAgentAccountsUpdate) =>
  update._tag === "Available"
    ? update.accounts.subscriptions.find(({ provider }) => provider === "openai")?.accounts[0]
        ?.label
    : update._tag;

const accountsLayer = (
  client: HttpClient.HttpClient,
  initial: ServerSettings,
  changes: Queue.Queue<ServerSettings>,
) =>
  layer.pipe(
    Layer.provide(
      Layer.mock(ServerSettingsService.ServerSettingsService)({
        getSettings: Effect.succeed(initial),
        subscribeChanges: Effect.succeed(Stream.fromQueue(changes)),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );

// Live: the service waits a moment to gather a burst of the app's changes before reading.
it.live("follows the instance's app as the settings add, move and remove it", () =>
  Effect.gen(function* () {
    const apps = yield* makeApps;
    const changes = yield* Queue.unbounded<ServerSettings>();
    yield* Effect.gen(function* () {
      const accounts = yield* ContextAgentAccounts;
      const seen = yield* Queue.unbounded<ContextAgentAccountsUpdate>();
      yield* accounts.subscribe(WORK).pipe(
        Stream.runForEach((update) => Queue.offer(seen, update)),
        Effect.forkScoped,
      );
      assert.strictEqual((yield* Queue.take(seen))._tag, "UnknownInstance");
      yield* Queue.offer(changes, settingsWith(workInstance));
      assert.strictEqual(openaiLabel(yield* Queue.take(seen)), "Work");
      yield* Queue.offer(
        changes,
        settingsWith({
          [WORK]: { driver: ProviderDriverKind.make("contextAgent"), config: {} },
        }),
      );
      assert.strictEqual(openaiLabel(yield* Queue.take(seen)), "ChatGPT 1");
      yield* Queue.offer(changes, settingsWith({}));
      assert.strictEqual((yield* Queue.take(seen))._tag, "UnknownInstance");
    }).pipe(Effect.provide(accountsLayer(apps.client, settingsWith({}), changes)), Effect.scoped);
  }),
);

it.live("a command's change reaches the open views without waiting for the app", () =>
  Effect.gen(function* () {
    const apps = yield* makeApps;
    const changes = yield* Queue.unbounded<ServerSettings>();
    yield* Effect.gen(function* () {
      const accounts = yield* ContextAgentAccounts;
      const seen = yield* Queue.unbounded<ContextAgentAccountsUpdate>();
      yield* accounts.subscribe(WORK).pipe(
        Stream.runForEach((update) => Queue.offer(seen, update)),
        Effect.forkScoped,
      );
      assert.strictEqual(openaiLabel(yield* Queue.take(seen)), "Work");
      const result = yield* accounts.command({
        instanceId: WORK,
        command: { _tag: "RenameAccount", provider: "openai", accountId: "p1", label: "Lab" },
      });
      assert.strictEqual(result._tag, "Changed");
      assert.strictEqual(openaiLabel(yield* Queue.take(seen)), "Lab");
      assert.deepEqual(apps.sent, ["127.0.0.1:5190/api/accounts"]);

      const unknown = yield* accounts
        .command({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          command: { _tag: "RemoveAccount", provider: "openai", accountId: "p1" },
        })
        .pipe(Effect.flip);
      assert.strictEqual(unknown.reason, "unknown_instance");
      assert.lengthOf(apps.sent, 1);
    }).pipe(
      Effect.provide(accountsLayer(apps.client, settingsWith(workInstance), changes)),
      Effect.scoped,
    );
  }),
);
