// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- Hosted handoff test uses a real localhost listener without an OpenAI account.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import { codexAuthHandoffUrl, readCodexAuthDelivery } from "@t3tools/shared/codexAuthHandoff";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { afterAll, beforeEach, vi } from "vite-plus/test";

const clerkStateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-desktop-clerk-"));
afterAll(() => {
  NodeFS.rmSync(clerkStateDir, { recursive: true, force: true });
});

const { requestSingleInstanceLockMock, setDesktopNameMock } = vi.hoisted(() => ({
  requestSingleInstanceLockMock: vi.fn((_additionalData?: Record<string, unknown>) => true),
  setDesktopNameMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    on: vi.fn(),
    once: vi.fn(),
    setDesktopName: setDesktopNameMock,
    getVersion: () => "0.0.37",
    isPackaged: false,
    getAppPath: () => "/tmp/.mount_T3/resources/app.asar",
    commandLine: {
      appendSwitch: vi.fn(),
      getSwitchValue: vi.fn(() => ""),
      hasSwitch: vi.fn(() => false),
    },
  },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
  },
}));

import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopCabriCodeAuth from "./DesktopCabriCodeAuth.ts";
import * as DesktopClerk from "./DesktopClerk.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPreReadyFileSystem from "./DesktopPreReadyFileSystem.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

const ignoreWebLinks = DesktopWebLinks.DesktopWebLinks.of({
  receive: () => Effect.void,
  setRendererReady: () => Effect.void,
});

const cloudAuthReceiving = (receiveCallback: (callback: { readonly token: string }) => void) =>
  ({
    receiveCallback: (callback: { readonly token: string }) =>
      Effect.sync(() => receiveCallback(callback)),
  }) as unknown as DesktopCabriCodeAuth.DesktopCabriCodeAuth["Service"];
const ignoreCloudAuth = cloudAuthReceiving(() => undefined);

const ignoreDialog = {
  showMessageBox: () => Effect.succeed({ response: 1, checkboxChecked: false }),
} as unknown as ElectronDialog.ElectronDialog["Service"];

const layerDesktopClerk = (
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
    showItemInFolder: () => Effect.void,
  },
  listeners = new Map<string, (...args: unknown[]) => void>(),
  stateDir = clerkStateDir,
  pathLayer = NodePathLayer.layerPosix,
  linux: DesktopPreReadyPlatform.DesktopPreReadyElectronOptions["Service"]["linux"] = null,
) => {
  const branding = DesktopEnvironment.resolveDesktopAppBranding({
    isDevelopment,
    appVersion: "0.1.15",
  });
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir,
    isDevelopment,
    appVersion: "0.1.15",
    branding,
    displayName: branding.displayName,
    appDataDirectory: "/tmp/app-data",
    platform,
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

  const electronApp = {
    setPath: (name: string, value: string) =>
      Effect.sync(() => {
        events.push(`setPath:${name}:${value}`);
      }),
    requestSingleInstanceLock: (additionalData?: Record<string, unknown>) =>
      Effect.sync(() => {
        events.push("requestSingleInstanceLock");
        return requestSingleInstanceLockMock(additionalData);
      }),
    quit: Effect.sync(() => {
      events.push("quit");
    }),
    setAsDefaultProtocolClient: (scheme: string) =>
      Effect.sync(() => {
        events.push(`setAsDefaultProtocolClient:${scheme}`);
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

  return DesktopClerk.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        pathLayer,
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
        Layer.succeed(ElectronApp.ElectronApp, electronApp),
        Layer.succeed(ElectronShell.ElectronShell, shell),
        Layer.succeed(DesktopPreReadyPlatform.DesktopPreReadyElectronOptions, {
          linux,
          linuxPasswordStoreCommandLine: null,
          completeForwardedLaunch: Effect.sync(() => {
            events.push("completeForwardedLaunch");
          }),
        }),
        Layer.succeed(HostProcess.HomeDirectory, clerkStateDir),
        DesktopConfig.layerTest({
          XDG_DATA_HOME: NodePath.join(clerkStateDir, "xdg-data"),
          T3CODE_HOME: NodePath.join(clerkStateDir, "t3-home"),
        }),
        fileSystemLayer,
      ),
    ),
  );
};

describe("DesktopClerk", () => {
  beforeEach(() => {
    requestSingleInstanceLockMock.mockReset().mockReturnValue(true);
    setDesktopNameMock.mockReset();
  });

  it.each([
    {
      name: "packaged macOS",
      isDevelopment: false,
      platform: "darwin" as const,
      userData: "/tmp/app-data/cabricode",
    },
    {
      name: "packaged Windows",
      isDevelopment: false,
      platform: "win32" as const,
      userData: "/tmp/app-data/cabricode",
    },
    {
      name: "development",
      isDevelopment: true,
      platform: "win32" as const,
      userData: "/tmp/app-data/cabricode-dev",
    },
    {
      name: "packaged Linux",
      isDevelopment: false,
      platform: "linux" as const,
      userData: "/tmp/app-data/cabricode",
      linux: {
        isDevelopment: false,
        linuxDesktopEntryName: "com.cabricode.CabriCode.desktop",
        passwordStore: null,
      },
    },
  ])(
    "finishes pre-ready setup before startup can yield to the event loop ($name)",
    ({ isDevelopment, platform, userData, linux = null }) => {
      const events: string[] = [];
      setDesktopNameMock.mockImplementation(() => {
        events.push("setDesktopName");
      });
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The assertion IS that the layer builds synchronously; it.effect would mask a regression to async.
      Effect.runSync(
        Effect.scoped(
          Layer.build(
            layerDesktopClerk(
              isDevelopment,
              events,
              platform,
              DesktopPreReadyFileSystem.layer,
              undefined,
              undefined,
              undefined,
              undefined,
              linux,
            ),
          ),
        ),
      );

      assert.deepEqual(events, [
        `setPath:userData:${userData}`,
        "requestSingleInstanceLock",
        ...(linux === null ? [] : ["setDesktopName"]),
        "on:second-instance",
        "on:open-url",
        "on:open-file",
        `setAsDefaultProtocolClient:${isDevelopment ? "cabricode-dev" : "cabricode"}`,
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
        const clerk = yield* DesktopClerk.DesktopClerk;
        if (entry === "before configure") listeners.get("second-instance")?.({}, ["t3"]);
        yield* clerk.configure();

        assert.equal(quit.mock.calls.length, 0);
        if (entry === "after configure") listeners.get("second-instance")!({}, ["t3"]);
        assert.strictEqual(yield* Effect.promise(() => revealed.promise), window);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, undefined, listeners)),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
        Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
        Effect.provide(DesktopState.layer),
        Effect.provideService(DesktopCabriCodeAuth.DesktopCabriCodeAuth, ignoreCloudAuth),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
      );
    },
  );

  it.effect("reopens a launch that arrives while shutdown has closed every window", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const relaunches: Array<unknown> = [];
    const reveal = vi.fn();
    const revealed = Promise.withResolvers<void>();
    const electronApp = {
      on: (eventName: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(eventName, listener);
        }),
      relaunch: (options: unknown) => Effect.sync(() => relaunches.push(options)),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronWindow = {
      currentMainOrFirst: Effect.succeedSome({ id: 1 }),
      reveal: () =>
        Effect.sync(() => {
          reveal();
          revealed.resolve();
        }),
    } as unknown as ElectronWindow.ElectronWindow["Service"];
    const launcher = { stageLabel: "Dev", execPath: "/opt/CabriCode/t3code" };

    return Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      const state = yield* DesktopState.DesktopState;
      yield* clerk.configure();
      // A restart or update install also sets quitting, but keeps the window and owns the exit.
      yield* Ref.set(state.quitting, true);
      listeners.get("second-instance")!({}, ["t3code"], "/tmp", launcher);
      yield* Effect.promise(() => revealed.promise);
      assert.deepEqual(relaunches, []);
      assert.equal(reveal.mock.calls.length, 1);

      yield* Ref.set(state.quitClosedWindows, true);
      listeners.get("second-instance")!({}, ["t3code", "--flag"], "/tmp", launcher);
      listeners.get("second-instance")!({}, ["t3code", "--again"], "/tmp", launcher);

      assert.deepEqual(relaunches, [{ execPath: launcher.execPath, args: ["--flag"] }]);
      assert.equal(reveal.mock.calls.length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopCabriCodeAuth.DesktopCabriCodeAuth, ignoreCloudAuth),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  });

  it.effect("delivers each queued startup link once, before later links", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const received: string[] = [];
    const first = "cabricode://new?prompt=first";
    const second = "cabricode://threads/env-1/thread-1";
    const later = "cabricode://new?prompt=later";
    const launchPair = "cabricode://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dabc";
    const delivered = Promise.withResolvers<void>();
    const electronApp = {
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => {
          listeners.set(name, listener);
        }),
    } as unknown as ElectronApp.ElectronApp["Service"];

    return Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      listeners.get("second-instance")?.({}, ["t3", first]);
      listeners.get("second-instance")?.({}, ["t3", second]);
      listeners.get("open-url")?.({ preventDefault: () => undefined }, launchPair);
      listeners.get("open-file")?.({ preventDefault: () => undefined }, "/tmp/page.html");
      assert.deepEqual(received, []);

      yield* clerk.configure();
      listeners.get("second-instance")!({}, ["t3", later]);
      yield* Effect.promise(() => delivered.promise);

      assert.deepEqual(received, [launchPair, "file:///tmp/page.html", first, second, later]);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopCabriCodeAuth.DesktopCabriCodeAuth, ignoreCloudAuth),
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

  it.effect.each([
    { platform: "darwin" as const, linux: null },
    {
      platform: "linux" as const,
      linux: {
        isDevelopment: false,
        linuxDesktopEntryName: "com.cabricode.CabriCode.desktop",
        passwordStore: null,
      },
    },
  ])(
    "quits a second launch before registering links or the application runtime on $platform",
    ({ platform, linux }) =>
      Effect.gen(function* () {
        requestSingleInstanceLockMock.mockReturnValueOnce(false);
        const events: string[] = [];
        const runtime = layerDesktopClerk(
          false,
          events,
          platform,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          linux,
        ).pipe(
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
          "setPath:userData:/tmp/app-data/cabricode",
          "requestSingleInstanceLock",
          "completeForwardedLaunch",
          "quit",
        ]);
        assert.equal(setDesktopNameMock.mock.calls.length, 0);
      }),
  );

  it.effect("prompts to switch channels when another channel hits second-instance", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const mainWindow = { id: 1 };
    const relaunched = Promise.withResolvers<string>();
    const relaunch = vi.fn((_reason: string, execPath: string) =>
      Effect.sync(() => relaunched.resolve(execPath)),
    );
    const messages: Array<[Electron.MessageBoxOptions, unknown]> = [];
    const responses = [1, 0, 0];
    const errorShown = Promise.withResolvers<void>();
    const electronApp = {
      whenReady: Effect.void,
      on: (name: string, listener: (...args: unknown[]) => void) =>
        Effect.sync(() => void listeners.set(name, listener)),
    } as unknown as ElectronApp.ElectronApp["Service"];
    const electronDialog = {
      showMessageBox: (options: Electron.MessageBoxOptions, owner?: unknown) =>
        Effect.sync(() => {
          messages.push([options, owner]);
          return { response: responses.shift() ?? 1, checkboxChecked: false };
        }),
      showErrorBox: () => Effect.sync(() => errorShown.resolve()),
    } as unknown as ElectronDialog.ElectronDialog["Service"];
    const electronWindow = {
      currentMainOrFirst: Effect.succeedSome(mainWindow),
      reveal: () => Effect.void,
    } as unknown as ElectronWindow.ElectronWindow["Service"];
    const nightly = {
      stageLabel: "Nightly",
      execPath: NodePath.join(clerkStateDir, "CabriCode (Nightly)"),
    };

    return Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      assert.deepEqual(requestSingleInstanceLockMock.mock.calls, [
        [{ stageLabel: "Beta", execPath: "/opt/T3-Beta.AppImage" }],
      ]);
      yield* clerk.configure({ relaunch });

      // App links this build does not know never trigger a channel-switch prompt.
      listeners.get("second-instance")!(
        {},
        ["nightly", "cabricode://app/?unknown=abc"],
        "/tmp",
        nightly,
      );
      yield* Effect.yieldNow;
      assert.equal(messages.length, 0);

      // Cancel keeps the running channel open.
      listeners.get("second-instance")!({}, ["nightly"], "/tmp", nightly);
      yield* Effect.yieldNow;
      assert.equal(relaunch.mock.calls.length, 0);

      // A missing launcher keeps this channel running and lets the user retry.
      listeners.get("second-instance")!({}, ["nightly"], "/tmp", nightly);
      yield* Effect.promise(() => errorShown.promise);
      yield* Effect.yieldNow;
      assert.equal(relaunch.mock.calls.length, 0);
      NodeFS.writeFileSync(nightly.execPath, "", { mode: 0o755 });

      // Confirm relaunches into the requested channel and keeps the guard set while shutting down.
      listeners.get("second-instance")!({}, ["nightly"], "/tmp", nightly);
      assert.equal(yield* Effect.promise(() => relaunched.promise), nightly.execPath);
      listeners.get("second-instance")!({}, ["nightly"], "/tmp", nightly);
      yield* Effect.yieldNow;
      assert.equal(messages.length, 3);
      const [prompt, owner] = messages[0]!;
      assert.deepInclude(prompt, { defaultId: 1, cancelId: 1 });
      assert.equal(owner, mainWindow);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerDesktopClerk(
          false,
          [],
          "linux",
          undefined,
          undefined,
          listeners,
          clerkStateDir,
          NodePathLayer.layer,
        ),
      ),
      Effect.provideService(HostProcess.Environment, { APPIMAGE: "/opt/T3-Beta.AppImage" }),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, electronDialog),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopCabriCodeAuth.DesktopCabriCodeAuth, ignoreCloudAuth),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
    );
  });
});

it.effect(
  "provider auth deep links navigate and reveal the running desktop without handling unknown app URLs",
  () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const revealed = Promise.withResolvers<void>();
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
    return Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      yield* clerk.configure();
      const event = { preventDefault: vi.fn() };
      listeners.get("open-url")!(event, "cabricode-dev://app/auth/callback?code=other");
      listeners.get("open-url")!(event, "cabricode://app/welcome");
      assert.equal(loadURL.mock.calls.length, 0);
      assert.equal(event.preventDefault.mock.calls.length, 0);
      listeners.get("second-instance")!({}, [
        "t3",
        "cabricode-dev://app/settings/providers?instanceId=work&code=never-forward",
      ]);
      yield* Effect.promise(() => revealed.promise);
      assert.deepEqual(loadURL.mock.calls, [
        ["cabricode-dev://app/settings/providers?instanceId=work"],
      ]);
      listeners.get("open-url")!(event, "cabricode-dev://app/welcome#agents:machine-id");
      assert.equal(event.preventDefault.mock.calls.length, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provideService(ElectronWindow.ElectronWindow, electronWindow),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopCabriCodeAuth.DesktopCabriCodeAuth, ignoreCloudAuth),
      Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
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
        returnUrl: "cabricode-dev://app/welcome#agents:remote-one",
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
        showItemInFolder: () => Effect.void,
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
        const clerk = yield* DesktopClerk.DesktopClerk;
        if (entry === "early-second-instance") {
          listeners.get("second-instance")?.({}, ["t3", link]);
        }
        yield* clerk.configure();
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
        Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, shell, listeners)),
        Effect.provideService(HostProcess.Arguments, entry === "startup" ? ["t3", link] : ["t3"]),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
        Effect.provideService(
          ElectronWindow.ElectronWindow,
          {} as ElectronWindow.ElectronWindow["Service"],
        ),
        Effect.provide(DesktopState.layer),
        Effect.provideService(DesktopCabriCodeAuth.DesktopCabriCodeAuth, ignoreCloudAuth),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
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
    const pairLink = "cabricode://pair?pairingUrl=https%3A%2F%2Fvps.example.com%2F%23token%3Dabc";
    yield* Effect.gen(function* () {
      const clerk = yield* DesktopClerk.DesktopClerk;
      yield* clerk.configure();
      const open = (url: string) => {
        const event = { preventDefault: vi.fn() };
        listeners.get("open-url")!(event, url);
        return event.preventDefault.mock.calls.length;
      };
      assert.strictEqual(open("https://example.com/page"), 1);
      assert.strictEqual(open("http://localhost:3000/"), 1);
      assert.strictEqual(open("cabricode://new?prompt=hi"), 1);
      assert.strictEqual(open("cabricode://threads/env-1/thread-1"), 1);
      assert.strictEqual(open(pairLink), 1);
      assert.strictEqual(open("cabricode://pair"), 0);
      assert.strictEqual(open("mailto:hello@example.com"), 0);
      assert.strictEqual(open("cabricode://somewhere-else"), 0);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(received, [
        "https://example.com/page",
        "http://localhost:3000/",
        "cabricode://new?prompt=hi",
        "cabricode://threads/env-1/thread-1",
        pairLink,
      ]);
    }).pipe(
      Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, undefined, listeners)),
      Effect.provideService(HostProcess.Arguments, ["t3"]),
      Effect.provideService(ElectronApp.ElectronApp, electronApp),
      Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
      Effect.provideService(
        ElectronWindow.ElectronWindow,
        {} as ElectronWindow.ElectronWindow["Service"],
      ),
      Effect.provide(DesktopState.layer),
      Effect.provideService(DesktopCabriCodeAuth.DesktopCabriCodeAuth, ignoreCloudAuth),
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

it.effect.each(["startup", "open-url", "second-instance"] as const)(
  "completes a cloud sign-in callback delivered through %s",
  (entry) =>
    Effect.gen(function* () {
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const received: string[] = [];
      const reveal = vi.fn();
      const callback = "cabricode-dev://auth/callback#token=one-time-code";
      const electronApp = {
        on: (name: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            listeners.set(name, listener);
          }),
      } as unknown as ElectronApp.ElectronApp["Service"];
      yield* Effect.gen(function* () {
        const clerk = yield* DesktopClerk.DesktopClerk;
        yield* clerk.configure();
        if (entry === "open-url") {
          const event = { preventDefault: vi.fn() };
          listeners.get("open-url")!(event, callback);
          assert.strictEqual(event.preventDefault.mock.calls.length, 1);
        }
        if (entry === "second-instance") listeners.get("second-instance")!({}, ["t3", callback]);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(received, ["one-time-code"]);
        assert.strictEqual(reveal.mock.calls.length, 0);
      }).pipe(
        Effect.provide(layerDesktopClerk(true, [], "darwin", undefined, undefined, listeners)),
        Effect.provideService(
          HostProcess.Arguments,
          entry === "startup" ? ["t3", callback] : ["t3"],
        ),
        Effect.provideService(ElectronApp.ElectronApp, electronApp),
        Effect.provideService(ElectronDialog.ElectronDialog, ignoreDialog),
        Effect.provideService(ElectronWindow.ElectronWindow, {
          reveal: () => Effect.sync(reveal),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Effect.provide(DesktopState.layer),
        Effect.provideService(
          DesktopCabriCodeAuth.DesktopCabriCodeAuth,
          cloudAuthReceiving(({ token }) => received.push(token)),
        ),
        Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
      );
    }),
);
