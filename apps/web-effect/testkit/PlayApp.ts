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
import { makeFakePlatform } from "@t3tools/client-runtime/testkit/FakePlatform";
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

import { AppRoute } from "../src/routes.ts";
import { analyticsDevice } from "../src/services/connection/platform.ts";
import * as Environments from "../src/services/Environments.ts";
import * as Layers from "../src/services/layers.ts";
import {
  codex,
  type FakeServer,
  type FakeServerOptions,
  makeFakeServer,
  replay,
} from "./FakeServer.ts";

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
  /** Answers more of this server's RPCs and HTTP routes before the Play mounts. */
  readonly setup?: (server: FakeServer) => void;
}

/**
 * Requests no fake server answered fail the Play: a missing answer leaves the app waiting, which
 * reads as an element missing. A failing Play lists them beside its own error.
 */
const reportUnanswered = (hosts: ReadonlyArray<FakeHost>) =>
  Effect.addFinalizer((exit) =>
    Effect.suspend(() => {
      const unanswered = hosts.flatMap((host) =>
        host.unansweredRequests.map((request) => `${host.environmentId}: ${request.tag}`),
      );
      if (unanswered.length === 0) return Effect.void;
      const message = `Requests the fake servers never answered:\n  ${unanswered.join("\n  ")}`;
      return exit._tag === "Success" ? Effect.die(new Error(message)) : Effect.logError(message);
    }),
  );

export interface PlayAppOptions {
  /** Where `Router.memory` starts; `/` when omitted. */
  readonly url?: string;
  readonly primary?: Omit<PlayHost, "environmentId">;
}

const originOf = (url: string) => {
  const parsed = new URL(url);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  return parsed.origin;
};

const servers = (options: PlayAppOptions) =>
  Effect.gen(function* () {
    const primary = yield* makeFakeHost({
      environmentId: PRIMARY_ENVIRONMENT_ID,
      label: options.primary?.label ?? "Local",
      httpBaseUrl: "http://local.test",
      // A real server resolves the default keybindings into every config it sends.
      serverConfig: {
        keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
        providers: [replay, codex],
        ...options.primary?.serverConfig,
      },
    });
    const primaryServer = makeFakeServer(primary, options.primary);
    options.primary?.setup?.(primaryServer);
    const hosts = [primary];
    yield* reportUnanswered(hosts);
    const byOrigin = new Map<string, FakeHost>();
    for (const host of hosts) for (const origin of host.origins) byOrigin.set(origin, host);
    const relay = yield* makeFakeRelay(TEST_RELAY_URL);

    // The page's own requests are relative; they go to the primary, the page's server.
    const fetch: typeof globalThis.fetch = (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, primary.httpBaseUrl);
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

    const platform = yield* makeFakePlatform({
      initialPlatformRegistrations: [
        new PrimaryConnectionRegistration({
          target: new PrimaryConnectionTarget({
            environmentId: primary.environmentId,
            label: primary.descriptor.label,
            httpBaseUrl: primary.httpBaseUrl,
            wsBaseUrl: primary.wsBaseUrl,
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
    );
    const environments = Environments.layerWith(
      connectionPlatform,
      FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    );
    return Layers.layerWith(environments).pipe(
      Layer.merge(
        Layer.succeed(PlayServers, {
          primary: primaryServer,
          byId: new Map([[primary.environmentId, primaryServer]]),
        }),
      ),
    );
  });

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  clear() {
    this.values.clear();
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
  setItem(key: string, value: string) {
    this.values.set(key, String(value));
  }
}

// Each Play gets empty browser storage of its own, removed when the Play ends.
const layerStorage = Layer.effectDiscard(
  Effect.acquireRelease(
    Effect.sync(() => {
      const saved = (["localStorage", "sessionStorage"] as const).map(
        (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
      );
      for (const [name] of saved) {
        Object.defineProperty(globalThis, name, {
          value: new MemoryStorage(),
          configurable: true,
          writable: true,
        });
      }
      return saved;
    }),
    (saved) =>
      Effect.sync(() => {
        for (const [name, descriptor] of saved) {
          if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
          else Object.defineProperty(globalThis, name, descriptor);
        }
      }),
  ),
);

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
    Layer.provideMerge(Layer.merge(testHost, layerStorage)),
  );
