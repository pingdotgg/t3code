import { type DesktopBridge } from "@t3tools/contracts/ipc";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  PrimaryConnectionRegistration,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import {
  type FakeHost,
  type FakeHostOptions,
  makeFakeHost,
  unaccounted,
} from "@t3tools/client-runtime/testkit/FakeHost";
import {
  type FakePlatform,
  makeFakePlatform,
  makeInMemoryStorage,
  seedBearerConnection,
} from "@t3tools/client-runtime/testkit/FakePlatform";
import {
  type FakeRelay,
  makeFakeDpopSigner,
  makeFakeRelay,
  TEST_RELAY_URL,
} from "@t3tools/client-runtime/testkit/FakeRelay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Socket from "effect/socket/Socket";
import * as Router from "effect/ui/Router";
import * as TestHtmlHost from "effect/ui/html/testing/TestHtmlHost";
import * as TestHost from "effect/ui/testing/TestHost";
import * as TestClock from "effect/testing/TestClock";

import { ReviewCommentInbox } from "../src/components/composer/reviewComments.ts";
import { DesktopBridgeRef, desktopCopyFileAtom, desktopWindowAtom } from "../src/lib/desktop.ts";
import { cloudConfiguredAtom } from "../src/cloud/publicConfig.ts";
import { clerkTokenOf, layerClerk, layerClerkNeverLoads } from "./FakeClerk.ts";
import { DESKTOP_WINDOW, fakeDesktopBridge } from "./FakeDesktop.ts";
import { VoiceOwners } from "../src/components/composer/voiceOwners.ts";
import { PreviewComposerInbox } from "../src/components/preview/PreviewComposerInbox.ts";
import { ThreadShortcutContext } from "../src/components/threadShortcutContext.ts";
import { HostRequestToastInbox } from "../src/components/cloud/hostRequestToast.ts";
import { AppRoute } from "../src/routes.ts";
import { HoverGroup } from "../src/ui/HoverGroup.ts";
import { DEFAULT_LOCALE, loadLocale } from "../src/i18n/messages.ts";
import { analyticsDevice, PageLocation } from "../src/services/connection/platform.ts";
import * as DesktopPreviewHost from "../src/services/desktop/DesktopPreviewHost.ts";
import * as Environments from "../src/services/Environments.ts";
import * as Layers from "../src/services/layers.ts";
import * as SourceControlApi from "../src/services/SourceControlApi.ts";
import { initialMemoryIssues, initialMemoryPullRequests } from "./fixtures/SourceControl.ts";
import {
  layerMediaReader,
  layerSystemSpeech,
  layerUploadTransport,
  layerWindow,
  type PageStorage,
} from "./FakeBrowser.ts";
import * as FakeMicrophone from "./FakeMicrophone.ts";
import * as FakeClientErrors from "./FakeClientErrors.ts";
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
    /** The server of a machine the Play has; dies naming it when the Play has no such machine. */
    readonly get: (environmentId: EnvironmentId) => FakeServer;
  }
>()("@t3tools/web-effect/testkit/PlayApp/PlayServers") {}

/** The T3 Connect relay a Play's account signs in to, with what it was asked. */
export class PlayRelay extends Context.Service<PlayRelay, FakeRelay>()(
  "@t3tools/web-effect/testkit/PlayApp/PlayRelay",
) {}

/** This device as the app's connections see it: its network, wakeups, cloud sign-in. */
export class PlayDevice extends Context.Service<PlayDevice, FakePlatform>()(
  "@t3tools/web-effect/testkit/PlayApp/PlayDevice",
) {}

export interface PlayHost extends FakeServerOptions {
  readonly environmentId: EnvironmentId;
  readonly label?: string;
  /** Where the server is reached; `http://<environment id>.test` unless set. */
  readonly origin?: string;
  readonly serverConfig?: FakeHostOptions["serverConfig"];
  /**
   * Replaces the default capabilities: uploads, fresh context, worktree bootstrap, voice, peer links,
   * side chats, command output, force stop, workspace moves, the server browser, issues and
   * scheduled-task thread modes, send modes and gate scripts, and npm release lookups.
   */
  readonly capabilities?: FakeHostOptions["capabilities"];
  /**
   * Sets the server's session and transport before the Play mounts, such as a session that needs
   * pairing or a config held back. Replies are the `answers` option's.
   */
  readonly transport?: (host: FakeHost) => void;
  /**
   * `"connect"`: a saved machine reached through T3 Connect, linked to the account on the fake
   * relay. `"account"`: linked to the account the same way, but not yet added on this browser;
   * the relay never answers its status check, so the app does not add it on its own.
   */
  readonly via?: "connect" | "account";
}

/**
 * What a fake server was asked and never accounted for fails the Play: a missing answer leaves
 * the app waiting, which reads as an element missing. The list joins the Play's own failure, so
 * a missing element is printed with the request that left it missing.
 */
const failOnUnaccounted = (servers: ReadonlyArray<FakeServer>) =>
  Effect.addFinalizer(() =>
    Effect.suspend(() => {
      const problems = servers.flatMap((server) => [
        ...unaccounted(server.host),
        ...server.misses.map((miss) => `${miss}, which the story never gave it nor asserted`),
      ]);
      if (problems.length === 0) return Effect.void;
      const message = `The fake servers were left with requests the story did not account for:\n  ${problems.join("\n  ")}\nGive the data in the server's options, or change a reply with \`answers\`.`;
      return Effect.die(new Error(message));
    }),
  );

/** What a current server advertises; a story spreads it to drop one. */
export const DEFAULT_CAPABILITIES = {
  repositoryIdentity: true,
  fileAttachments: { maxUploadBytes: 50 * 1024 * 1024 },
  freshContext: true,
  requiredWorktreeBootstrap: true,
  voiceTranscription: true,
  cloudVoiceTranscription: true,
  peerLinks: true,
  sideChats: true,
  threadWorkspaceMoves: true,
  commandOutputStreaming: true,
  threadForceStop: true,
  serverBrowser: true,
  issues: true,
  scheduledTaskThreadModes: true,
  scheduledTaskSendMode: true,
  scheduledTaskGateScripts: true,
  npmReleaseLookup: true,
  reviewFileGroups: true,
  guestShareList: true,
} satisfies FakeHostOptions["capabilities"];

export interface PlayAppOptions {
  /** Where `Router.memory` starts; `/` when omitted. */
  readonly url?: string;
  /** The browser's system voices; installed unless `"none"`. */
  readonly systemVoices?: "none" | "installed";
  /** The memory history the Router keeps, for a story that reads what it saved. */
  readonly history?: ReturnType<typeof Router.memoryHistory>;
  /** The page's own server. */
  readonly primary?: Omit<PlayHost, "environmentId">;
  /** Machines this browser saved a connection to before, connected over bearer tokens. */
  readonly saved?: ReadonlyArray<PlayHost>;
  /** Local storage as an earlier visit left it, such as `storedLocally` read before a reload. */
  readonly storage?: PageStorage;
  /** The desktop bridge members the story uses, over `DESKTOP_WINDOW`; a browser when omitted. */
  readonly desktop?: Partial<DesktopBridge>;
  /**
   * The desktop's preview host (its webviews, element picks, captures and favicons), over one
   * that hosts nothing; a browser's when omitted. Its webviews need a DOM the test host lacks.
   */
  readonly desktopPreview?: Partial<DesktopPreviewHost.DesktopPreviewHost["Service"]>;
  /**
   * A build with T3 Connect, signed in as this account over the fake relay (`PlayRelay`); a
   * build without it when omitted.
   */
  readonly connectAccountId?: string;
  /** A build with T3 Connect whose sign-in never loads, as when Clerk's script is blocked. */
  readonly connectSignInNeverLoads?: boolean;
  /**
   * The hosted app (app.t3.codes): the page is served from the hosted origin and has no primary
   * server, so it runs on the machines in `saved` alone.
   */
  readonly hosted?: boolean;
}

/** Where the page is served from: the hosted app's origin, or its primary server's. */
const pageOrigin = (options: PlayAppOptions) =>
  options.hosted === true
    ? new URL(DEFAULT_HOSTED_APP_URL).origin
    : (options.primary?.origin ?? `http://${PRIMARY_ENVIRONMENT_ID}.test`);

const originOf = (url: string) => {
  const parsed = new URL(url);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  return parsed.origin;
};

const makeServer = Effect.fn("PlayApp.makeServer")(function* (host: PlayHost) {
  const fake = yield* makeFakeHost({
    environmentId: host.environmentId,
    label: host.label ?? host.environmentId,
    httpBaseUrl: host.origin ?? `http://${host.environmentId}.test`,
    capabilities: host.capabilities ?? DEFAULT_CAPABILITIES,
    // A real server resolves the default keybindings into every config it sends.
    serverConfig: {
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      providers: [replay, codex],
      ...host.serverConfig,
    },
  });
  // A real server never mints an id twice, even across the visits a story reopens the page for.
  const idPrefix = (yield* (yield* SecureRandom.SecureRandom).uuidV4()).slice(0, 8);
  host.transport?.(fake);
  return makeFakeServer(fake, { idPrefix, ...host });
}, Effect.provide(SecureRandom.layerWebCrypto));

const servers = (options: PlayAppOptions) =>
  Effect.gen(function* () {
    const primary = yield* makeServer({
      label: "Local",
      ...options.primary,
      environmentId: PRIMARY_ENVIRONMENT_ID,
    });
    const saved = yield* Effect.forEach(options.saved ?? [], (host) => makeServer(host));
    const all = [primary, ...saved];
    yield* failOnUnaccounted(all);
    // A story's language switch loads a catalog, whose locale is global: the next story starts
    // in English again.
    yield* Effect.addFinalizer(() => Effect.ignore(loadLocale(DEFAULT_LOCALE)));
    const byOrigin = new Map<string, FakeHost>();
    for (const { host } of all) for (const origin of host.origins) byOrigin.set(origin, host);
    const relay = yield* makeFakeRelay(TEST_RELAY_URL);
    // A cloud sign-in covers this device's relay session too, as the app's CloudSession does.
    const cloudAccount =
      options.connectAccountId === undefined
        ? {}
        : {
            initialCloudAccount: {
              accountId: options.connectAccountId,
              clerkToken: clerkTokenOf(options.connectAccountId),
            },
          };

    // The page's own requests are relative; they go to the primary, the page's server.
    const fetch: typeof globalThis.fetch = (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, primary.host.httpBaseUrl);
      // The page's own blobs and data never leave it.
      if (url.protocol === "blob:" || url.protocol === "data:")
        return globalThis.fetch(input, init);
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
    for (const [index, { host }] of saved.entries()) {
      const via = options.saved?.[index]?.via;
      if (via === "account") {
        relay.linkHost(host).statusHeld = Effect.never;
        continue;
      }
      if (via === "connect") {
        relay.linkHost(host);
        storage.targetsByEnv.set(host.environmentId, [
          new RelayConnectionTarget({
            environmentId: host.environmentId,
            label: host.descriptor.label,
          }),
        ]);
        continue;
      }
      seedBearerConnection(storage, {
        environmentId: host.environmentId,
        label: host.descriptor.label,
        httpBaseUrl: host.httpBaseUrl,
        wsBaseUrl: host.wsBaseUrl,
      });
    }
    const platform = yield* makeFakePlatform({
      ...cloudAccount,
      storage,
      initialPlatformRegistrations:
        options.hosted === true
          ? []
          : [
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
      Layer.succeed(PageLocation, {
        origin: pageOrigin(options),
        href: Effect.succeed(new URL(options.url ?? "/", pageOrigin(options)).href),
      }),
    );
    const environments = Environments.layerOnPlatform(
      connectionPlatform,
      FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    );
    const browserPlatform = Layer.mergeAll(
      FakeMicrophone.layer,
      FakeClientErrors.layer,
      layerUploadTransport(fetch),
      layerMediaReader(fetch),
      layerSystemSpeech(options.systemVoices),
    );
    const desktopPreview = options.desktopPreview;
    return Layers.layerOnPlatform(environments, browserPlatform).pipe(
      Layer.merge(
        desktopPreview === undefined
          ? Layer.empty
          : Layer.effect(
              DesktopPreviewHost.DesktopPreviewHost,
              Effect.map(DesktopPreviewHost.DesktopPreviewHost, (host) =>
                DesktopPreviewHost.DesktopPreviewHost.of({ ...host, ...desktopPreview }),
              ),
            ).pipe(Layer.provide(DesktopPreviewHost.layerDisabled)),
      ),
      Layer.merge(Layer.succeed(PlayDevice, platform)),
      Layer.merge(Layer.succeed(PlayRelay, relay)),
      Layer.merge(
        Layer.sync(PlayServers, () => {
          const byId = new Map(all.map((server) => [server.host.environmentId, server]));
          return {
            primary,
            get: (environmentId) => {
              const server = byId.get(environmentId);
              if (server === undefined) {
                throw new Error(
                  `The Play has no server for ${environmentId}; save it in \`saved\`.`,
                );
              }
              return server;
            },
          };
        }),
      ),
    );
  });

/** 2026-01-01T00:00:00Z: a Play's clock starts where a browser's would, before anything is scheduled. */
const PLAY_START = 1_767_225_600_000;
const layerStartTime = Layer.effectDiscard(
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    // A page reopened later in the same story keeps the time the first one reached.
    now < PLAY_START ? TestClock.setTime(PLAY_START) : Effect.void,
  ),
);

/**
 * The app's window-wide references default to one instance per process. Each Play is its own
 * window, so it gets fresh ones and no story sees another's voice owners, inboxes or hovers.
 */
const layerWindowReferences = Layer.mergeAll(
  Layer.sync(VoiceOwners, () => VoiceOwners.defaultValue()),
  Layer.sync(ReviewCommentInbox, () => ReviewCommentInbox.defaultValue()),
  Layer.sync(PreviewComposerInbox, () => PreviewComposerInbox.defaultValue()),
  Layer.sync(ThreadShortcutContext, () => ThreadShortcutContext.defaultValue()),
  Layer.sync(HostRequestToastInbox, () => HostRequestToastInbox.defaultValue()),
  HoverGroup.layer,
);

// `TestHtmlHost` follows focus, so a Play can read what `HtmlCommand.focus` focused.
const testHost = Layer.merge(TestHost.layer(), TestHtmlHost.layer());

const appOver = (options: PlayAppOptions) =>
  Layer.unwrap(servers(options)).pipe(
    Layer.merge(
      Router.memory({
        routes: AppRoute,
        url: options.url ?? "/",
        ...(options.history === undefined ? {} : { history: options.history }),
      }),
    ),
    Layer.provideMerge(
      AtomRegistry.layerOptions({
        initialValues: [
          [desktopWindowAtom, options.desktop !== undefined],
          [desktopCopyFileAtom, typeof bridgeOf(options)?.copyFile === "function"],
          [cloudConfiguredAtom, connectBuild(options)],
        ],
      }),
    ),
  );

const connectBuild = (options: PlayAppOptions) =>
  options.connectAccountId !== undefined || options.connectSignInNeverLoads === true;

const clerkOf = (options: PlayAppOptions) =>
  options.connectSignInNeverLoads === true
    ? layerClerkNeverLoads
    : layerClerk(options.connectAccountId);

const bridgeOf = (options: PlayAppOptions) =>
  options.desktop === undefined
    ? undefined
    : fakeDesktopBridge({ ...DESKTOP_WINDOW, ...options.desktop });

const desktopOf = (options: PlayAppOptions) => Layer.succeed(DesktopBridgeRef, bridgeOf(options));

/**
 * The app's real services over client-runtime's fake servers, with a memory Router and the
 * test host beneath, so a Play exercises the same code the app runs down to the wire.
 */
export const makePlayApp = (options: PlayAppOptions = {}) =>
  playAppServices(options).pipe(Layer.provideMerge(playAppHost(options)));

/** `makePlayApp`'s test host, window and clock, for a Play that builds the services later. */
export const playAppHost = (options: PlayAppOptions = {}) =>
  Layer.mergeAll(
    testHost,
    layerWindow(new URL(options.url ?? "/", pageOrigin(options)).href, options.storage),
    layerStartTime,
    layerWindowReferences,
    desktopOf(options),
    clerkOf(options),
  );

/** `makePlayApp`'s fake servers, app services, Router and atom registry, over `playAppHost`. */
export const playAppServices = appOver;

/**
 * `makePlayApp` for a browser test, which mounts with `BrowserHost` into the real page: the same
 * services and fake servers over the page's own window and clock, with no test host.
 */
export const makeBrowserApp = (options: PlayAppOptions = {}) =>
  appOver(options).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerWindowReferences,
        desktopOf(options),
        clerkOf(options),
        layerPageStorage(options.storage?.local ?? {}),
      ),
    ),
  );

/** Writes `entries` to the real page's local storage for the test, putting back what was there. */
const layerPageStorage = (entries: Readonly<Record<string, string>>) =>
  Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.sync(() => {
        const previous = Object.keys(entries).map(
          (key) => [key, localStorage.getItem(key)] as const,
        );
        for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value);
        return previous;
      }),
      (previous) =>
        Effect.sync(() => {
          for (const [key, value] of previous) {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
          }
        }),
    ),
  );

/**
 * The page's own machine's SourceControlApi over `makePlayApp`, for a test of a command that reads
 * it; the hosted pull requests and issues are `fixtures/SourceControl.ts`'s.
 */
export const sourceControlPlayApp = (options: PlayAppOptions = {}) =>
  SourceControlApi.layer.pipe(Layer.provideMerge(makePlayApp(withHostedRepository(options))));

/** `sourceControlPlayApp` for a browser test, over `makeBrowserApp`. */
export const sourceControlBrowserApp = (options: PlayAppOptions = {}) =>
  SourceControlApi.layer.pipe(Layer.provideMerge(makeBrowserApp(withHostedRepository(options))));

const withHostedRepository = (options: PlayAppOptions): PlayAppOptions => ({
  ...options,
  primary: {
    pullRequests: { hosted: initialMemoryPullRequests() },
    issues: { hosted: initialMemoryIssues() },
    ...options.primary,
  },
});
