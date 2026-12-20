import { EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import {
  type FakeHost,
  type FakeHostOptions,
  makeFakeHost,
} from "@t3tools/client-runtime/testkit/FakeHost";
import {
  makeFakePlatform,
  makeInMemoryStorage,
  seedBearerConnection,
} from "@t3tools/client-runtime/testkit/FakePlatform";
import {
  makeFakeDpopSigner,
  makeFakeRelay,
  TEST_RELAY_URL,
} from "@t3tools/client-runtime/testkit/FakeRelay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import * as Socket from "effect/socket/Socket";
import { Router } from "effect/ui";
import { TestHtmlHost } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import * as TestClock from "effect/testing/TestClock";

import { AppRoute } from "../src/routes.ts";
import { analyticsDevice, PageOrigin } from "../src/services/connection/platform.ts";
import * as Environments from "../src/services/Environments.ts";
import * as Layers from "../src/services/layers.ts";
import { layerStorage, layerUploadTransport } from "./FakeBrowser.ts";
import * as FakeMicrophone from "./FakeMicrophone.ts";
import {
  codex,
  type FakeServer,
  type FakeServerOptions,
  makeFakeServer,
  replay,
} from "./FakeServer.ts";

/** The page's own server, the primary environment. */
export const PRIMARY_ENVIRONMENT_ID = EnvironmentId.make("local");

/** The fake servers behind a Play, one per environment; the primary serves the page. */
export class PlayServers extends Context.Service<
  PlayServers,
  {
    readonly primary: FakeServer;
    readonly byId: ReadonlyMap<EnvironmentId, FakeServer>;
  }
>()("@t3tools/web-effect/testkit/PlayApp/PlayServers") {}

export interface PlayHost extends FakeServerOptions {
  readonly environmentId: EnvironmentId;
  readonly label?: string;
  readonly serverConfig?: FakeHostOptions["serverConfig"];
  /** Replaces the default capabilities: uploads up to 50 MiB, fresh context, worktree bootstrap, voice. */
  readonly capabilities?: FakeHostOptions["capabilities"];
  /** Answers more of this server's RPCs and HTTP routes before the Play mounts. */
  readonly setup?: (server: FakeServer) => void;
}

/**
 * Requests no fake server answered fail the Play: a missing answer leaves the app waiting, which
 * reads as an element missing. A failing Play lists them beside its own error.
 */
const failOnUnanswered = (hosts: ReadonlyArray<FakeHost>) =>
  Effect.addFinalizer((exit) =>
    Effect.suspend(() => {
      const unanswered = hosts.flatMap((host) => [
        ...host.unansweredRequests.map((request) => `${host.environmentId}: ${request.tag}`),
        ...host.unhandledHttpRequests.map(
          (request) => `${host.environmentId}: HTTP ${request.method} ${request.pathname}`,
        ),
      ]);
      if (unanswered.length === 0) return Effect.void;
      const message = `Requests the fake servers never answered:\n  ${unanswered.join("\n  ")}`;
      return exit._tag === "Success" ? Effect.die(new Error(message)) : Effect.logError(message);
    }),
  );

const DEFAULT_CAPABILITIES = {
  repositoryIdentity: true,
  fileAttachments: { maxUploadBytes: 50 * 1024 * 1024 },
  freshContext: true,
  requiredWorktreeBootstrap: true,
  voiceTranscription: true,
  cloudVoiceTranscription: true,
} satisfies FakeHostOptions["capabilities"];

export interface PlayAppOptions {
  /** Where `Router.memory` starts; `/` when omitted. */
  readonly url?: string;
  /** The page's own server. */
  readonly primary?: Omit<PlayHost, "environmentId">;
  /** Machines this browser saved a connection to before, connected over bearer tokens. */
  readonly saved?: ReadonlyArray<PlayHost>;
}

const originOf = (url: string) => {
  const parsed = new URL(url);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  return parsed.origin;
};

const makeServer = Effect.fn("PlayApp.makeServer")(function* (host: PlayHost, httpBaseUrl: string) {
  const fake = yield* makeFakeHost({
    environmentId: host.environmentId,
    label: host.label ?? host.environmentId,
    httpBaseUrl,
    capabilities: host.capabilities ?? DEFAULT_CAPABILITIES,
    // A real server resolves the default keybindings into every config it sends.
    serverConfig: {
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      providers: [replay, codex],
      ...host.serverConfig,
    },
  });
  const server = makeFakeServer(fake, host);
  host.setup?.(server);
  return server;
});

const servers = (options: PlayAppOptions) =>
  Effect.gen(function* () {
    const primary = yield* makeServer(
      { label: "Local", ...options.primary, environmentId: PRIMARY_ENVIRONMENT_ID },
      "http://local.test",
    );
    const saved = yield* Effect.forEach(options.saved ?? [], (host) =>
      makeServer(host, `http://${host.environmentId}.test`),
    );
    const all = [primary, ...saved];
    yield* failOnUnanswered(all.map((server) => server.host));
    const byOrigin = new Map<string, FakeHost>();
    for (const { host } of all) for (const origin of host.origins) byOrigin.set(origin, host);
    const relay = yield* makeFakeRelay(TEST_RELAY_URL);

    // The page's own requests are relative; they go to the primary, the page's server.
    const fetch: typeof globalThis.fetch = (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, primary.host.httpBaseUrl);
      if (url.origin === relay.origin) return relay.handleFetch(url, init ?? {});
      const host = byOrigin.get(url.origin);
      if (host === undefined) return Promise.reject(new TypeError(`No fake server for ${raw}`));
      return host.handleFetch(url, init ?? {});
    };
    const webSocket: Socket.WebSocketConstructor["Service"] = (url) => {
      const host = byOrigin.get(originOf(url));
      if (host === undefined) throw new Error(`No fake server for ${url}`);
      return host.openSocket(url) as unknown as globalThis.WebSocket;
    };

    const storage = makeInMemoryStorage();
    for (const { host } of saved) {
      seedBearerConnection(storage, {
        environmentId: host.environmentId,
        label: host.descriptor.label,
        httpBaseUrl: host.httpBaseUrl,
        wsBaseUrl: host.wsBaseUrl,
      });
    }
    const platform = yield* makeFakePlatform({
      storage,
      initialPlatformRegistrations: [
        new PrimaryConnectionRegistration({
          target: new PrimaryConnectionTarget({
            environmentId: primary.host.environmentId,
            label: primary.host.descriptor.label,
            httpBaseUrl: primary.host.httpBaseUrl,
            wsBaseUrl: primary.host.wsBaseUrl,
          }),
        }),
      ],
    });
    const remoteHttp = layerRemoteHttpClient(fetch);
    const signer = makeFakeDpopSigner();
    const connectionPlatform = Layer.mergeAll(
      platform.makeLayer(),
      remoteHttp,
      signer.layer,
      relay.layerClient.pipe(Layer.provide(Layer.merge(remoteHttp, signer.layer))),
      Layer.succeed(Socket.WebSocketConstructor, webSocket),
      Layer.succeed(ClientCapabilities.AnalyticsDevice, analyticsDevice),
      Layer.succeed(PageOrigin, { origin: primary.host.httpBaseUrl }),
    );
    const environments = Environments.layerWith(
      connectionPlatform,
      FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    );
    const browserPlatform = Layer.merge(FakeMicrophone.layer, layerUploadTransport(fetch));
    return Layers.layerWith(environments, browserPlatform).pipe(
      Layer.merge(
        Layer.succeed(PlayServers, {
          primary,
          byId: new Map(all.map((server) => [server.host.environmentId, server])),
        }),
      ),
    );
  });

/** 2026-01-01T00:00:00Z: a Play's clock starts where a browser's would, before anything is scheduled. */
const PLAY_START = 1_767_225_600_000;
const layerStartTime = Layer.effectDiscard(TestClock.setTime(PLAY_START));

// `TestHtmlHost` follows focus, so a Play can read what `HtmlCommand.focus` focused.
const testHost = Layer.merge(TestHost.layer(), TestHtmlHost.layer());

/**
 * The app's real services over client-runtime's fake servers, with a memory Router and the
 * test host beneath, so a Play exercises the same code the app runs down to the wire.
 */
export const makePlayApp = (options: PlayAppOptions = {}) =>
  Layer.unwrap(servers(options)).pipe(
    Layer.merge(Router.memory({ routes: AppRoute, url: options.url ?? "/" })),
    Layer.provideMerge(AtomRegistry.layer),
    Layer.provideMerge(Layer.mergeAll(testHost, layerStorage, layerStartTime)),
  );
