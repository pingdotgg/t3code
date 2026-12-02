// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off - Hosted handoff test uses a real localhost listener without an OpenAI account.
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import { codexAuthHandoffUrl, readCodexAuthDelivery } from "@t3tools/shared/codexAuthHandoff";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { afterAll, beforeEach, vi } from "vite-plus/test";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopAuth from "./DesktopAuth.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopInstanceLinks from "./DesktopInstanceLinks.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

const testRootDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-auth-"));
afterAll(() => {
  NodeFS.rmSync(testRootDir, { recursive: true, force: true });
});

const requestSingleInstanceLockMock = vi.fn(() => true);

const ignoreWebLinks = DesktopWebLinks.DesktopWebLinks.of({
  receive: () => Effect.void,
  setRendererReady: () => Effect.void,
});

const ignoreAuth = DesktopAuth.DesktopAuth.of({
  getState: Effect.succeed({
    relayUrl: null,
    signedIn: false,
    accountId: null,
    email: null,
    displayName: null,
    accessToken: null,
    accessTokenExpiresAt: null,
  }),
  signIn: () => Effect.die("unexpected signIn"),
  getToken: Effect.succeed(null),
  signOut: Effect.void,
  handleCallbackUrl: () => Effect.succeed(false),
});

const layerDesktopInstanceLinks = (
  isDevelopment = true,
  events: string[] = [],
  platform: NodeJS.Platform = "darwin",
  fileSystemLayer: Layer.Layer<FileSystem.FileSystem> = FileSystem.layerNoop({
    exists: () => Effect.succeed(false),
  }),
  shell: ElectronShell.ElectronShell["Service"] = {
    openExternal: () => Effect.succeed(true),
    openSystemSettings: () => Effect.succeed(false),
    copyText: () => Effect.void,
  },
  listeners = new Map<string, (...args: unknown[]) => void>(),
  stateDir = testRootDir,
) => {
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir,
    isDevelopment,
    appDataDirectory: "/tmp/app-data",
    platform,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  const electronApp = {
    setPath: (name: string, value: string) =>
      Effect.sync(() => {
        events.push(`setPath:${name}:${value}`);
      }),
    requestSingleInstanceLock: Effect.sync(() => {
      events.push("requestSingleInstanceLock");
      return requestSingleInstanceLockMock();
    }),
    quit: Effect.sync(() => {
      events.push("quit");
    }),
    on: (name: string, listener: (...args: unknown[]) => void) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push(`on:${name}`);
          listeners.set(name, listener);
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(name);
          }),
      ).pipe(Effect.asVoid),
  } as unknown as ElectronApp.ElectronApp["Service"];

  return DesktopInstanceLinks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodePathLayer.layerPosix,
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
        Layer.succeed(ElectronApp.ElectronApp, electronApp),
        Layer.succeed(ElectronShell.ElectronShell, shell),
        fileSystemLayer,
      ),
    ),
  );
};

function makeFakeSafeStorage(
  encryptionAvailable: boolean,
): ElectronSafeStorage.ElectronSafeStorage["Service"] {
  const prefix = "enc-v1:";
  return {
    isEncryptionAvailable: Effect.succeed(encryptionAvailable),
    encryptString: (value) => Effect.succeed(new TextEncoder().encode(`${prefix}${value}`)),
    decryptString: (bytes) =>
      Effect.try({
        try: () => {
          const decoded = new TextDecoder().decode(bytes);
          if (!decoded.startsWith(prefix)) throw new Error("bad ciphertext");
          return decoded.slice(prefix.length);
        },
        catch: (cause) => new ElectronSafeStorage.ElectronSafeStorageDecryptError({ cause }),
      }),
    selectedStorageBackend: Effect.succeedNone,
  };
}

function makeAuthTestLayer(options: {
  readonly stateDir: string;
  readonly isDevelopment?: boolean;
  readonly encryptionAvailable?: boolean;
  readonly openExternal?: (url: string) => Effect.Effect<boolean>;
  readonly httpHandler?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, never>;
  readonly broadcasted?: Array<{ readonly channel: string; readonly args: readonly unknown[] }>;
  readonly revealMock?: (window: unknown) => void;
}) {
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir: options.stateDir,
    isDevelopment: options.isDevelopment ?? false,
    appDataDirectory: "/tmp/app-data",
    platform: "darwin",
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  const shell = ElectronShell.ElectronShell.of({
    openExternal: (url) =>
      options.openExternal ? options.openExternal(String(url)) : Effect.succeed(true),
    openSystemSettings: () => Effect.succeed(false),
    copyText: () => Effect.void,
  });

  const mainWindow = { id: 1 } as ElectronWindow.ElectronWindow["Service"] extends never
    ? never
    : never;

  const electronWindow = {
    currentMainOrFirst: Effect.succeedSome(mainWindow as never),
    reveal: (window: unknown) =>
      Effect.sync(() => {
        options.revealMock?.(window);
      }),
    sendAll: (channel: string, ...args: readonly unknown[]) =>
      Effect.sync(() => {
        options.broadcasted?.push({ channel, args });
      }),
  } as unknown as ElectronWindow.ElectronWindow["Service"];

  const httpClient = HttpClient.make((request) =>
    options.httpHandler
      ? options.httpHandler(request)
      : Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 500 }))),
  );

  return DesktopAuth.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        PlatformNodeCrypto.layer,
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
        Layer.succeed(
          ElectronSafeStorage.ElectronSafeStorage,
          makeFakeSafeStorage(options.encryptionAvailable ?? true),
        ),
        Layer.succeed(ElectronShell.ElectronShell, shell),
        Layer.succeed(ElectronWindow.ElectronWindow, electronWindow),
        Layer.succeed(HttpClient.HttpClient, httpClient),
      ),
    ),
  );
}

function sha256Base64UrlSync(value: string): string {
  const hash = NodeCrypto.createHash("sha256").update(value).digest();
  return Base64Url.encode(hash);
}

describe("DesktopInstanceLinks", () => {
  beforeEach(() => {
    requestSingleInstanceLockMock.mockReset().mockReturnValue(true);
  });

  it.each([
    {
      name: "packaged macOS",
      isDevelopment: false,
      platform: "darwin" as const,
      userData: "/tmp/app-data/t3code-v2",
    },
    {
      name: "packaged Linux",
      isDevelopment: false,
      platform: "linux" as const,
      userData: "/tmp/app-data/t3code-v2",
    },
    {
      name: "packaged Windows",
      isDevelopment: false,
      platform: "win32" as const,
      userData: "/tmp/app-data/t3code-v2",
    },
    {
      name: "development",
      isDevelopment: true,
      platform: "win32" as const,
      userData: "/tmp/app-data/t3code-dev",
    },
  ])(
    "claims single-instance lock and registers early URL handlers synchronously ($name)",
    ({ isDevelopment, platform, userData }) => {
      const events: string[] = [];
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The assertion IS that the layer builds synchronously; it.effect would mask a regression to async.
      Effect.runSync(
        Effect.scoped(
          Layer.build(
            layerDesktopInstanceLinks(
              isDevelopment,
              events,
              platform,
              DesktopPreReadyFileSystem.layer,
            ),
          ),
        ),
      );

      assert.deepEqual(events, [
        `setPath:userData:${userData}`,
        "requestSingleInstanceLock",
        "on:second-instance",
        "on:open-url",
      ]);
    },
  );

  it.effect.each(["before configure", "after configure"] as const)(
    "reveals the running window when a second instance launches %s",
    (entry) => {
      const quit = vi.fn();
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const revealed = Promise.withResolvers<unknown>();
      const window = { id: 1 };
      const electronApp = {
        quit: Effect.sync(quit),
        on: (eventName: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(eventName, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      const electronWindow = {
        currentMainOrFirst: Effect.succeedSome(window),
        reveal: (value: unknown) => Effect.sync(() => revealed.resolve(value)),
      } as unknown as ElectronWindow.ElectronWindow["Service"];

      return Effect.gen(function* () {
        const instanceLinks = yield* DesktopInstanceLinks.DesktopInstanceLinks;
        if (entry === "before configure") listeners.get("second-instance")?.({}, ["t3"]);
        yield* instanceLinks.configure;

        assert.equal(quit.mock.calls.length, 0);
        if (entry === "after configure") listeners.get("second-instance")!({}, ["t3"]);
        assert.strictEqual(yield* Effect.promise(() => revealed.promise), window);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerDesktopInstanceLinks(true, [], "darwin", undefined, undefined, listeners),
        ),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
        Effect.provideService(DesktopAuth.DesktopAuth, ignoreAuth),
      );
    },
  );

  it.effect("delivers each queued startup link once, before later links", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const received: string[] = [];
    const first = "t3code://new?prompt=first";
    const second = "t3code://threads/env-1/thread-1";
    const later = "t3code://new?prompt=later";
    const launchPair = "t3code://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dabc";
    const delivered = Promise.withResolvers<void>();
    const electronApp = {
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];

    return Effect.gen(function* () {
      const instanceLinks = yield* DesktopInstanceLinks.DesktopInstanceLinks;
      listeners.get("second-instance")?.({}, ["t3", first]);
      listeners.get("second-instance")?.({}, ["t3", second]);
      listeners.get("open-url")?.({ preventDefault: () => undefined }, launchPair);
      assert.deepEqual(received, []);

      yield* instanceLinks.configure;
      listeners.get("second-instance")!({}, ["t3", later]);
      yield* Effect.promise(() => delivered.promise);

      assert.deepEqual(received, [launchPair, first, second, later]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerDesktopInstanceLinks(true, [], "darwin", undefined, undefined, listeners),
      ),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provideService(DesktopAuth.DesktopAuth, ignoreAuth),
      Effect.provideService(
        DesktopWebLinks.DesktopWebLinks,
        DesktopWebLinks.DesktopWebLinks.of({
          receive: (url) =>
            Effect.sync(() => {
              received.push(url);
              if (url === later) delivered.resolve();
            }),
          setRendererReady: () => Effect.void,
        }),
      ),
    );
  });

  it.effect.each(["darwin", "win32", "linux"] as const)(
    "quits a second launch before initializing the application runtime on %s",
    (platform) =>
      Effect.gen(function* () {
        requestSingleInstanceLockMock.mockReturnValueOnce(false);
        const events: string[] = [];
        const runtime = layerDesktopInstanceLinks(false, events, platform).pipe(
          Layer.flatMap(() =>
            Layer.effectDiscard(
              Effect.sync(() => {
                events.push("initializeApplicationRuntime");
              }),
            ),
          ),
        );
        const exit = yield* Effect.exit(Effect.scoped(Layer.build(runtime)));

        assert.isTrue(Exit.hasInterrupts(exit));
        assert.deepEqual(events, [
          "setPath:userData:/tmp/app-data/t3code-v2",
          "requestSingleInstanceLock",
          "quit",
        ]);
      }),
  );

  it.effect(
    "routes OpenConnect scheme callbacks to DesktopAuth and provider auth deep links to window",
    () => {
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const revealed = Promise.withResolvers<void>();
      const callbackReceived = Promise.withResolvers<string>();
      const loadURL = vi.fn(async (_url: string) => undefined);
      const window = { loadURL };
      const electronApp = {
        on: (name: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(name, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      const electronWindow = {
        currentMainOrFirst: Effect.succeedSome(window),
        reveal: () => Effect.sync(() => revealed.resolve()),
      } as unknown as ElectronWindow.ElectronWindow["Service"];
      const auth = DesktopAuth.DesktopAuth.of({
        ...ignoreAuth,
        handleCallbackUrl: (url) =>
          Effect.sync(() => {
            callbackReceived.resolve(url);
            return true;
          }),
      });
      return Effect.gen(function* () {
        const instanceLinks = yield* DesktopInstanceLinks.DesktopInstanceLinks;
        yield* instanceLinks.configure;
        const event = { preventDefault: vi.fn() };
        const oauthCallback = "t3code-dev://auth/callback?code=oc_1&state=st_1";
        listeners.get("open-url")!(event, oauthCallback);
        assert.equal(event.preventDefault.mock.calls.length, 1);
        assert.equal(yield* Effect.promise(() => callbackReceived.promise), oauthCallback);

        listeners.get("open-url")!(event, "t3code://app/welcome");
        assert.equal(loadURL.mock.calls.length, 0);
        assert.equal(event.preventDefault.mock.calls.length, 1);
        listeners.get("second-instance")!({}, [
          "t3",
          "t3code-dev://app/settings/providers?instanceId=work&code=never-forward",
        ]);
        yield* Effect.promise(() => revealed.promise);
        assert.deepEqual(loadURL.mock.calls, [
          ["t3code-dev://app/settings/providers?instanceId=work"],
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerDesktopInstanceLinks(true, [], "darwin", undefined, undefined, listeners),
        ),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
        Effect.provideService(DesktopAuth.DesktopAuth, auth),
      );
    },
  );

  it.effect.each(["startup", "open-url", "early-second-instance"] as const)(
    "receives hosted web sign-in through the desktop %s handler",
    (entry) =>
      Effect.gen(function* () {
        const port = yield* Effect.promise(async () => {
          const server = NodeHttp.createServer();
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("address");
          await new Promise<void>((resolve) => server.close(() => resolve()));
          return address.port;
        });
        const authorize = new URL("https://auth.openai.com/api/accounts/authorize");
        authorize.search = new URLSearchParams({
          client_id: "dynamic_agent_client",
          response_type: "code",
          redirect_uri: `http://127.0.0.1:${port}/auth/callback`,
          state: "a".repeat(43),
          code_challenge_method: "S256",
          code_challenge: "b".repeat(43),
        }).toString();
        const request = {
          authorizationUrl: authorize.toString(),
          returnUrl: "https://app.t3.codes/welcome#agents:remote-one",
          environmentId: EnvironmentId.make("remote-one"),
          instanceId: ProviderInstanceId.make("work"),
          flowId: "flow-one",
        };
        const link = codexAuthHandoffUrl(request, true);
        const delivered = Promise.withResolvers<string>();
        const shell = ElectronShell.ElectronShell.of({
          openExternal: (value) =>
            Effect.promise(async () => {
              const url = new URL(String(value));
              const callback = new URL(url.searchParams.get("redirect_uri")!);
              callback.search = new URLSearchParams({
                state: url.searchParams.get("state")!,
                code: "test-code",
                client_id: "oaiapp_test",
              }).toString();
              const response = await fetch(callback, { redirect: "manual" });
              delivered.resolve(response.headers.get("location")!);
              return true;
            }),
          openSystemSettings: () => Effect.succeed(false),
          copyText: () => Effect.void,
        });
        const listeners = new Map<string, (...args: unknown[]) => void>();
        const electronApp = {
          whenReady: Effect.void,
          on: (name: string, listener: (...args: unknown[]) => void) =>
            Effect.sync(() => {
              listeners.set(name, listener);
            }),
        } as unknown as ElectronApp.ElectronApp["Service"];
        yield* Effect.gen(function* () {
          const instanceLinks = yield* DesktopInstanceLinks.DesktopInstanceLinks;
          if (entry === "early-second-instance") {
            listeners.get("second-instance")?.({}, ["t3", link]);
          }
          yield* instanceLinks.configure;
          if (entry === "open-url") {
            const event = { preventDefault: vi.fn() };
            listeners.get("open-url")!(event, link);
            assert.strictEqual(event.preventDefault.mock.calls.length, 1);
          }
          const delivery = readCodexAuthDelivery(yield* Effect.promise(() => delivered.promise));
          assert.strictEqual(delivery?.environmentId, request.environmentId);
          assert.strictEqual(delivery?.instanceId, request.instanceId);
          assert.strictEqual(delivery?.flowId, request.flowId);
          assert.strictEqual(delivery?.returnUrl, request.returnUrl);
        }).pipe(
          Effect.provide(
            layerDesktopInstanceLinks(true, [], "darwin", undefined, shell, listeners),
          ),
          Effect.provideService(HostProcess.Arguments, entry === "startup" ? ["t3", link] : ["t3"]),
          Effect.provideService(ElectronApp.ElectronApp, electronApp),
          Effect.provideService(
            ElectronWindow.ElectronWindow,
            {} as ElectronWindow.ElectronWindow["Service"],
          ),
          Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
          Effect.provideService(DesktopAuth.DesktopAuth, ignoreAuth),
        );
      }),
  );

  it.effect("hands web and app links to the renderer and leaves other links alone", () =>
    Effect.gen(function* () {
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const electronApp = {
        whenReady: Effect.void,
        on: (name: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(name, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      const received: Array<string> = [];
      const pairLink = "t3code://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dabc";
      yield* Effect.gen(function* () {
        const instanceLinks = yield* DesktopInstanceLinks.DesktopInstanceLinks;
        yield* instanceLinks.configure;
        const open = (url: string) => {
          const event = { preventDefault: vi.fn() };
          listeners.get("open-url")!(event, url);
          return event.preventDefault.mock.calls.length;
        };
        assert.strictEqual(open("https://example.com/page"), 1);
        assert.strictEqual(open("http://localhost:3000/"), 1);
        assert.strictEqual(open("t3code://new?prompt=hi"), 1);
        assert.strictEqual(open("t3code://threads/env-1/thread-1"), 1);
        assert.strictEqual(open(pairLink), 1);
        assert.strictEqual(open("t3code://pair"), 0);
        assert.strictEqual(open("mailto:hello@example.com"), 0);
        assert.strictEqual(open("t3code://somewhere-else"), 0);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(received, [
          "https://example.com/page",
          "http://localhost:3000/",
          "t3code://new?prompt=hi",
          "t3code://threads/env-1/thread-1",
          pairLink,
        ]);
      }).pipe(
        Effect.provide(
          layerDesktopInstanceLinks(true, [], "darwin", undefined, undefined, listeners),
        ),
        Effect.provideService(HostProcess.Arguments, ["t3"]),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(
          ElectronWindow.ElectronWindow,
          {} as ElectronWindow.ElectronWindow["Service"],
        ),
        Effect.provideService(DesktopAuth.DesktopAuth, ignoreAuth),
        Effect.provideService(
          DesktopWebLinks.DesktopWebLinks,
          DesktopWebLinks.DesktopWebLinks.of({
            receive: (url) => Effect.sync(() => void received.push(url)),
            setRendererReady: () => Effect.void,
          }),
        ),
      );
    }),
  );
});

describe("DesktopAuth", () => {
  it.effect(
    "runs system-browser PKCE authorize, validates state, exchanges token, persists encrypted via safeStorage, refreshes, and signs out",
    () =>
      Effect.gen(function* () {
        const stateDir = NodeFS.mkdtempSync(NodePath.join(testRootDir, "pkce-flow-"));
        const broadcasted: Array<{ readonly channel: string; readonly args: readonly unknown[] }> =
          [];
        const revealMock = vi.fn();
        const openedUrls: Array<string> = [];
        const tokenRequests: Array<Record<string, string>> = [];
        const logoutRequests: Array<{ authorization: string; body: string }> = [];
        let refreshCount = 0;

        const authLayer = makeAuthTestLayer({
          stateDir,
          isDevelopment: false,
          encryptionAvailable: true,
          broadcasted,
          revealMock,
          openExternal: (url) =>
            Effect.sync(() => {
              openedUrls.push(url);
              return true;
            }),
          httpHandler: (request) =>
            Effect.sync(() => {
              const url = new URL(request.url);
              if (url.pathname === "/oauth/token") {
                const bodyText =
                  request.body._tag === "Uint8Array"
                    ? new TextDecoder().decode(request.body.body)
                    : "";
                const params = Object.fromEntries(new URLSearchParams(bodyText).entries());
                tokenRequests.push(params);
                if (params.grant_type === "authorization_code") {
                  assert.equal(params.client_id, "t3code-desktop");
                  assert.equal(params.redirect_uri, "t3code://auth/callback");
                  const opened = new URL(openedUrls[0]!);
                  assert.equal(
                    sha256Base64UrlSync(params.code_verifier!),
                    opened.searchParams.get("code_challenge"),
                  );
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      access_token: "oc_at_initial",
                      token_type: "Bearer",
                      expires_in: 300,
                      refresh_token: "oc_rt_1",
                      scope:
                        "openid profile email offline_access environment:connect environment:status",
                      user: {
                        id: "usr_123",
                        email: "marcus@example.com",
                        displayName: "Marcus",
                      },
                    }),
                  );
                }
                if (params.grant_type === "refresh_token") {
                  refreshCount += 1;
                  assert.equal(params.client_id, "t3code-desktop");
                  assert.equal(params.user_id, "usr_123");
                  assert.equal(params.refresh_token, "oc_rt_1");
                  return HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      access_token: "oc_at_refreshed",
                      token_type: "Bearer",
                      expires_in: 600,
                      refresh_token: "oc_rt_2",
                      scope:
                        "openid profile email offline_access environment:connect environment:status",
                    }),
                  );
                }
              }
              if (url.pathname === "/v1/auth/logout") {
                logoutRequests.push({
                  authorization: request.headers.authorization ?? "",
                  body:
                    request.body._tag === "Uint8Array"
                      ? new TextDecoder().decode(request.body.body)
                      : "",
                });
                return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
              }
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
            }),
        });

        yield* Effect.gen(function* () {
          const auth = yield* DesktopAuth.DesktopAuth;

          const initialState = yield* auth.getState;
          assert.equal(initialState.signedIn, false);
          assert.isNull(yield* auth.getToken);

          const signInFiber = yield* auth
            .signIn({ relayUrl: "https://relay.example.test/", provider: "github" })
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;

          assert.equal(openedUrls.length, 1);
          const authorizeUrl = new URL(openedUrls[0]!);
          assert.equal(authorizeUrl.origin, "https://relay.example.test");
          assert.equal(authorizeUrl.pathname, "/oauth/authorize");
          assert.equal(authorizeUrl.searchParams.get("client_id"), "t3code-desktop");
          assert.equal(authorizeUrl.searchParams.get("redirect_uri"), "t3code://auth/callback");
          assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
          assert.equal(
            authorizeUrl.searchParams.get("scope"),
            "openid profile email offline_access environment:connect environment:status",
          );
          assert.equal(authorizeUrl.searchParams.get("provider"), "github");
          const stateParam = authorizeUrl.searchParams.get("state")!;
          assert.isAbove(stateParam.length, 16);

          // Mismatched state is ignored without disturbing the active sign-in flow.
          assert.isTrue(
            yield* auth.handleCallbackUrl("t3code://auth/callback?code=evil&state=wrong-state"),
          );
          assert.equal(tokenRequests.length, 0);

          // Matching state completes exchange.
          assert.isTrue(
            yield* auth.handleCallbackUrl(
              `t3code://auth/callback?code=oc_code_1&state=${encodeURIComponent(stateParam)}`,
            ),
          );
          const signedInState = yield* Fiber.join(signInFiber);
          assert.equal(signedInState.signedIn, true);
          assert.equal(signedInState.relayUrl, "https://relay.example.test");
          assert.equal(signedInState.accountId, "usr_123");
          assert.equal(signedInState.email, "marcus@example.com");
          assert.equal(signedInState.displayName, "Marcus");
          assert.equal(signedInState.accessToken, "oc_at_initial");
          assert.equal(revealMock.mock.calls.length, 2);

          // Encrypted persistence file exists and does not expose plaintext access token.
          const persistedPath = NodePath.join(stateDir, "openconnect-auth.enc");
          const rawFile = NodeFS.readFileSync(persistedPath, "utf8");
          assert.include(rawFile, '"encryption":"safeStorage"');
          assert.notInclude(rawFile, "oc_at_initial");
          assert.notInclude(rawFile, "oc_rt_1");

          // Fresh token returns cached token without refreshing.
          assert.equal(yield* auth.getToken, "oc_at_initial");
          assert.equal(refreshCount, 0);

          // Advance clock within skew window -> triggers refresh_token grant.
          yield* TestClock.adjust(Duration.seconds(250));
          assert.equal(yield* auth.getToken, "oc_at_refreshed");
          assert.equal(refreshCount, 1);

          // Sign-out can revoke the stored session even after the access token expires.
          yield* TestClock.adjust(Duration.seconds(601));
          yield* auth.signOut;
          assert.deepEqual(logoutRequests, [
            {
              authorization: "Bearer oc_at_refreshed",
              body: JSON.stringify({ refresh_token: "oc_rt_2" }),
            },
          ]);
          assert.isFalse(NodeFS.existsSync(persistedPath));
          const afterSignOut = yield* auth.getState;
          assert.equal(afterSignOut.signedIn, false);
          assert.isNull(afterSignOut.accessToken);
          assert.equal(broadcasted.length, 3);
          assert.equal(broadcasted[0]?.channel, IpcChannels.OPENCONNECT_AUTH_STATE_CHANGE_CHANNEL);
          const lastBroadcast = broadcasted[2];
          assert.isDefined(lastBroadcast);
          assert.equal((lastBroadcast.args[0] as { readonly signedIn: boolean }).signedIn, false);
        }).pipe(Effect.provide(authLayer));
      }),
  );

  it.effect(
    "reloads persisted session, supports /v1/auth/me fallback, and falls back when safeStorage is unavailable",
    () =>
      Effect.gen(function* () {
        const stateDir = NodeFS.mkdtempSync(NodePath.join(testRootDir, "fallback-flow-"));
        let callbackTriggerUrl = "";

        const writerLayer = makeAuthTestLayer({
          stateDir,
          isDevelopment: true,
          encryptionAvailable: false,
          openExternal: (url) =>
            Effect.sync(() => {
              callbackTriggerUrl = url;
              return true;
            }),
          httpHandler: (request) =>
            Effect.sync(() => {
              const url = new URL(request.url);
              if (url.pathname === "/oauth/token") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    access_token: "oc_at_headless",
                    token_type: "Bearer",
                    expires_in: 3600,
                    refresh_token: "oc_rt_headless",
                    scope: "openid profile email offline_access",
                  }),
                );
              }
              if (url.pathname === "/v1/auth/me") {
                assert.equal(request.headers.authorization, "Bearer oc_at_headless");
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    user: {
                      id: "usr_me",
                      email: "me@example.com",
                      displayName: "Me User",
                    },
                  }),
                );
              }
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
            }),
        });

        yield* Effect.gen(function* () {
          const auth = yield* DesktopAuth.DesktopAuth;
          const signInFiber = yield* auth
            .signIn({ relayUrl: "http://127.0.0.1:8787" })
            .pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          const authorizeUrl = new URL(callbackTriggerUrl);
          assert.equal(authorizeUrl.searchParams.get("redirect_uri"), "t3code-dev://auth/callback");
          assert.isFalse(authorizeUrl.searchParams.has("provider"));
          const stateParam = authorizeUrl.searchParams.get("state")!;
          yield* auth.handleCallbackUrl(
            `t3code-dev://auth/callback?code=code_dev&state=${encodeURIComponent(stateParam)}`,
          );
          const signedIn = yield* Fiber.join(signInFiber);
          assert.equal(signedIn.accountId, "usr_me");
          assert.equal(signedIn.email, "me@example.com");
          assert.equal(signedIn.displayName, "Me User");
        }).pipe(Effect.provide(writerLayer));

        const persistedPath = NodePath.join(stateDir, "openconnect-auth.enc");
        assert.include(NodeFS.readFileSync(persistedPath, "utf8"), '"encryption":"none"');

        // A new DesktopAuth instance reloads the persisted session cleanly.
        const readerLayer = makeAuthTestLayer({
          stateDir,
          isDevelopment: true,
          encryptionAvailable: false,
          httpHandler: (request) =>
            Effect.sync(() => {
              const url = new URL(request.url);
              if (url.pathname === "/oauth/token") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ error: "invalid_grant" }, { status: 400 }),
                );
              }
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
            }),
        });

        yield* Effect.gen(function* () {
          const auth = yield* DesktopAuth.DesktopAuth;
          const now = yield* Clock.currentTimeMillis;
          const reloaded = yield* auth.getState;
          assert.equal(reloaded.signedIn, true);
          assert.equal(reloaded.accountId, "usr_me");
          assert.isAbove(reloaded.accessTokenExpiresAt ?? 0, now);

          // Advance past expiry -> refresh fails with 400 invalid_grant -> session cleared.
          yield* TestClock.adjust(Duration.seconds(3700));
          assert.isNull(yield* auth.getToken);
          const cleared = yield* auth.getState;
          assert.equal(cleared.signedIn, false);
          assert.isFalse(NodeFS.existsSync(persistedPath));
        }).pipe(Effect.provide(readerLayer));
      }),
  );
});
