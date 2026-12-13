import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { Headers, HttpClient, HttpClientRequest, UrlParams } from "effect/http";

import * as PrimaryEnvironmentHttpLayer from "./httpLayer";

function createSignal<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("primary environment HTTP layer", { concurrent: false }, () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "window");
    vi.unstubAllGlobals();
  });

  it.effect("uses cookie credentials for browser primary environments", () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: {
          href: "http://127.0.0.1:3773/settings",
          origin: "http://127.0.0.1:3773",
        },
      },
    });

    return Effect.gen(function* () {
      yield* HttpClient.get("http://127.0.0.1:3773/api/auth/session");

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).toBe("include");
      expect(request.headers.get("authorization")).toBeNull();
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect("uses bearer auth without cookies for desktop-managed primaries", () => {
    const requested = createSignal<void>();
    const bearerToken = createSignal<string>();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app" },
        desktopBridge: {
          getLocalEnvironmentBootstrap: () => ({
            label: "Local environment",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            bootstrapToken: "desktop-bootstrap-token",
          }),
          getLocalEnvironmentBearerToken: () => {
            requested.resolve(undefined);
            return bearerToken.promise;
          },
        } as unknown as DesktopBridge,
      },
    });

    return Effect.gen(function* () {
      const requestFiber = yield* HttpClient.get(
        "http://127.0.0.1:3773/api/connect/link-state",
      ).pipe(Effect.forkChild);
      yield* Effect.promise(() => requested.promise);
      expect(fetchMock).not.toHaveBeenCalled();
      bearerToken.resolve("desktop-bearer-token");
      yield* Fiber.join(requestFiber);

      const request = new Request(fetchMock.mock.calls[0]?.[0], fetchMock.mock.calls[0]?.[1]);
      expect(request.credentials).not.toBe("include");
      expect(request.headers.get("authorization")).toBe("Bearer desktop-bearer-token");
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect("refreshes a rejected desktop bearer token once and retries the request", () => {
    let currentToken = "desktop-bearer-token-1";
    const rejections: Array<string> = [];
    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const accepted = request.headers.get("authorization") === "Bearer desktop-bearer-token-2";
      return Promise.resolve(new Response(null, { status: accepted ? 200 : 401 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app" },
        desktopBridge: {
          getLocalEnvironmentBearerToken: (options?: { readonly rejectedToken?: string }) => {
            if (options?.rejectedToken !== undefined) {
              rejections.push(options.rejectedToken);
              currentToken = "desktop-bearer-token-2";
            }
            return Promise.resolve(currentToken);
          },
        } as unknown as DesktopBridge,
      },
    });

    return Effect.gen(function* () {
      const response = yield* HttpClient.get("http://127.0.0.1:3773/api/connect/link-state");
      expect(response.status).toBe(200);
      expect(rejections).toEqual(["desktop-bearer-token-1"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerForCurrentOrigin()));
  });

  it.effect("preserves credential redaction for the wrapped HTTP client", () =>
    Effect.gen(function* () {
      expect(yield* Headers.CurrentRedactedNames).toEqual(
        expect.arrayContaining(["dpop", "expo-session"]),
      );
      expect(yield* UrlParams.CurrentRedactedNames).toEqual(
        expect.arrayContaining(["token", "access_token"]),
      );
    }).pipe(Effect.provide(PrimaryEnvironmentHttpLayer.layerWithDesktopPrimaryBearerHandle(fetch))),
  );

  it.effect("expands the desktop primary handle only for its bound origin", () => {
    const sent: Array<string | null> = [];
    const fetchMock = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Request(input, init).headers.get("authorization");
      sent.push(authorization);
      return Promise.resolve(
        Response.json({ authenticated: authorization === "Bearer desktop-bearer-token-2" }),
      );
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        desktopBridge: {
          getLocalEnvironmentBearerToken: (options?: { readonly rejectedToken?: string }) =>
            Promise.resolve(
              options?.rejectedToken ? "desktop-bearer-token-2" : "desktop-bearer-token-1",
            ),
        } as unknown as DesktopBridge,
      },
    });
    const handle =
      PrimaryEnvironmentHttpLayer.bindDesktopPrimaryBearerHandle("http://127.0.0.1:3773/");
    const getSession = (origin: string) =>
      Effect.flatMap(HttpClient.HttpClient, (client) =>
        client.execute(
          HttpClientRequest.get(`${origin}/api/auth/session`).pipe(
            HttpClientRequest.bearerToken(handle),
          ),
        ),
      );

    return Effect.gen(function* () {
      yield* getSession("http://127.0.0.1:3774");
      const response = yield* getSession("http://127.0.0.1:3773");
      expect(yield* response.json).toEqual({ authenticated: true });
      expect(sent).toEqual([
        null,
        "Bearer desktop-bearer-token-1",
        "Bearer desktop-bearer-token-2",
      ]);
    }).pipe(
      Effect.provide(PrimaryEnvironmentHttpLayer.layerWithDesktopPrimaryBearerHandle(fetchMock)),
    );
  });
});
