import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { beforeEach, describe, vi } from "vite-plus/test";

const { registerMock, unregisterMock } = vi.hoisted(() => ({
  registerMock: vi.fn<(accelerator: string, callback: () => void) => boolean>(),
  unregisterMock: vi.fn<(accelerator: string) => void>(),
}));

vi.mock("electron", () => ({
  globalShortcut: {
    register: registerMock,
    unregister: unregisterMock,
  },
}));

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopStopHotkey from "./DesktopStopHotkey.ts";

beforeEach(() => {
  registerMock.mockReset().mockReturnValue(true);
  unregisterMock.mockReset();
});

function makeTestLayer(options?: {
  readonly platform?: NodeJS.Platform;
  readonly localEnvironmentEnabled?: boolean;
  readonly onRequest?: (request: {
    readonly url: string;
    readonly method: string;
    readonly authorization: string | undefined;
  }) => Effect.Effect<void>;
}) {
  return DesktopStopHotkey.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: options?.platform ?? "win32",
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
          get: Effect.succeed({
            localEnvironmentEnabled: options?.localEnvironmentEnabled ?? true,
          }),
        } as unknown as DesktopAppSettings.DesktopAppSettings["Service"]),
        Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
          primary: Effect.succeed({
            currentConfig: Effect.succeedSome({
              httpBaseUrl: new URL("http://127.0.0.1:3773"),
            }),
          }),
        } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
        Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
          getBearerToken: Effect.succeed("desktop-bearer-token"),
        }),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            (
              options?.onRequest?.({
                url: request.url,
                method: request.method,
                authorization: request.headers.authorization,
              }) ?? Effect.void
            ).pipe(
              Effect.as(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ stoppedThreads: 1 }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

describe("DesktopStopHotkey", () => {
  it.effect(
    "registers the global hotkey on win32, POSTs with the bearer when triggered, and unregisters on scope close",
    () =>
      Effect.gen(function* () {
        const received = yield* Deferred.make<{
          readonly url: string;
          readonly method: string;
          readonly authorization: string | undefined;
        }>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const hotkey = yield* DesktopStopHotkey.DesktopStopHotkey;
            yield* hotkey.initialize;

            expect(registerMock).toHaveBeenCalledTimes(1);
            expect(registerMock.mock.calls[0]?.[0]).toBe(
              DesktopStopHotkey.DESKTOP_STOP_ACCELERATOR,
            );

            const callback = registerMock.mock.calls[0]?.[1];
            expect(callback).toBeTypeOf("function");
            callback!();

            const req = yield* Deferred.await(received);
            expect(req).toEqual({
              url: `http://127.0.0.1:3773${DesktopStopHotkey.DESKTOP_STOP_PATH}`,
              method: "POST",
              authorization: "Bearer desktop-bearer-token",
            });
          }).pipe(
            Effect.provide(
              makeTestLayer({
                onRequest: (req) => Deferred.succeed(received, req).pipe(Effect.asVoid),
              }),
            ),
          ),
        );

        expect(unregisterMock).toHaveBeenCalledTimes(1);
        expect(unregisterMock).toHaveBeenCalledWith(DesktopStopHotkey.DESKTOP_STOP_ACCELERATOR);
      }),
  );

  it.effect("does not register on non-win32 platforms or when local environment is disabled", () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const hotkey = yield* DesktopStopHotkey.DesktopStopHotkey;
          yield* hotkey.initialize;
        }).pipe(Effect.provide(makeTestLayer({ platform: "darwin" }))),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const hotkey = yield* DesktopStopHotkey.DesktopStopHotkey;
          yield* hotkey.initialize;
        }).pipe(
          Effect.provide(makeTestLayer({ platform: "win32", localEnvironmentEnabled: false })),
        ),
      );
      expect(registerMock).not.toHaveBeenCalled();
      expect(unregisterMock).not.toHaveBeenCalled();
    }),
  );
});
