import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {}, removeHandler: () => {} },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openExternal: async () => {} },
}));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopDeepLinks from "./DesktopDeepLinks.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopWorkosAuth from "./DesktopWorkosAuth.ts";

const { requestSingleInstanceLockMock } = vi.hoisted(() => ({
  requestSingleInstanceLockMock: vi.fn(() => true),
}));

const ignoreWebLinks = DesktopWebLinks.DesktopWebLinks.of({
  receive: () => Effect.void,
  setRendererReady: () => Effect.void,
});

function makeDeepLinksLayer(input: {
  readonly isDevelopment?: boolean;
  readonly events?: string[];
  readonly listeners?: Map<string, (...args: unknown[]) => void>;
  readonly whenReady?: Effect.Effect<void>;
}) {
  const events = input.events ?? [];
  const listeners = input.listeners ?? new Map<string, (...args: unknown[]) => void>();
  const environment = DesktopEnvironment.DesktopEnvironment.of({
    stateDir: "/tmp/wrapper-deeplinks-state",
    isDevelopment: input.isDevelopment ?? true,
    isPackaged: false,
    appDataDirectory: "/tmp/app-data",
    platform: "darwin",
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
    whenReady: input.whenReady ?? Effect.void,
    quit: Effect.sync(() => {
      events.push("quit");
    }),
    setAsDefaultProtocolClient: (scheme: string) =>
      Effect.sync(() => {
        events.push(`setAsDefaultProtocolClient:${scheme}`);
        return true;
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

  const shell: ElectronShell.ElectronShell["Service"] = {
    openExternal: () => Effect.succeed(true),
    openSystemSettings: () => Effect.succeed(false),
    copyText: () => Effect.void,
  };

  return {
    electronApp,
    layer: DesktopDeepLinks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodePathLayer.layerPosix,
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, environment),
          Layer.succeed(ElectronApp.ElectronApp, electronApp),
          Layer.succeed(ElectronShell.ElectronShell, shell),
          FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
        ),
      ),
    ),
  };
}

describe("DesktopDeepLinks", () => {
  beforeEach(() => {
    requestSingleInstanceLockMock.mockReset().mockReturnValue(true);
  });

  it.effect("quits and interrupts startup when another instance already holds the lock", () =>
    Effect.gen(function* () {
      requestSingleInstanceLockMock.mockReturnValue(false);
      const events: string[] = [];
      const { layer } = makeDeepLinksLayer({ events });

      const exit = yield* Effect.scoped(
        DesktopDeepLinks.DesktopDeepLinks.pipe(Effect.provide(layer)),
      ).pipe(Effect.exit);

      assert.isTrue(Exit.isFailure(exit));
      assert.include(events, "requestSingleInstanceLock");
      assert.include(events, "quit");
    }),
  );

  it.effect(
    "routes buffered WorkOS open-url callbacks to DesktopWorkosAuth and reveals window",
    () =>
      Effect.gen(function* () {
        const listeners = new Map<string, (...args: unknown[]) => void>();
        const handledCallbacks: string[] = [];
        const revealedWindows: unknown[] = [];
        const revealed = yield* Deferred.make<void>();
        const appReady = yield* Deferred.make<void>();
        const fakeWindow = { id: "main-window" };
        const { electronApp, layer } = makeDeepLinksLayer({
          isDevelopment: true,
          listeners,
          whenReady: Deferred.await(appReady),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const deepLinks = yield* DesktopDeepLinks.DesktopDeepLinks;
            const openUrl = listeners.get("open-url");
            assert.isDefined(openUrl);

            let prevented = false;
            openUrl!(
              {
                preventDefault: () => {
                  prevented = true;
                },
              },
              "wrapper-dev://auth/callback?code=test-code&state=test-state",
            );
            assert.isTrue(prevented);

            yield* deepLinks.configure.pipe(
              Effect.provideService(ElectronApp.ElectronApp, electronApp),
              Effect.provideService(ElectronWindow.ElectronWindow, {
                currentMainOrFirst: Effect.succeedSome(fakeWindow),
                reveal: (win: unknown) =>
                  Effect.sync(() => {
                    revealedWindows.push(win);
                  }).pipe(Effect.andThen(Deferred.succeed(revealed, undefined)), Effect.asVoid),
              } as unknown as ElectronWindow.ElectronWindow["Service"]),
              Effect.provideService(DesktopWebLinks.DesktopWebLinks, ignoreWebLinks),
              Effect.provideService(DesktopWorkosAuth.DesktopWorkosAuth, {
                isConfigured: true,
                handleCallbackUrl: (url: string) =>
                  Effect.sync(() => {
                    handledCallbacks.push(url);
                    return true;
                  }),
              }),
            );

            assert.deepEqual(handledCallbacks, []);
            yield* Deferred.succeed(appReady, undefined);
            yield* Deferred.await(revealed);
          }).pipe(Effect.provide(layer)),
        ).pipe(Effect.provideService(HostProcess.Arguments, []));

        assert.deepEqual(handledCallbacks, [
          "wrapper-dev://auth/callback?code=test-code&state=test-state",
        ]);
        assert.deepEqual(revealedWindows, [fakeWindow]);
      }),
  );
});
