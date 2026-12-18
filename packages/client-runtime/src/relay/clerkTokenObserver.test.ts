import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  classifyClerkTokenFailure,
  formatClerkTokenFailureDetail,
  observeClerkRelayTokenRequests,
  sanitizeClerkTokenFailureMessage,
} from "./clerkTokenObserver.ts";

type MockRequestInit = {
  readonly method?: string;
  readonly path?: string;
  readonly signal?: AbortSignal | null;
};

describe("clerkTokenObserver", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("records HTTP 429/5xx failures and clears them on a subsequent 200 response", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: new Headers({ "retry-after": "15" }),
        payload: { errors: [{ code: "too_many_requests" }] },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        payload: { jwt: "ok" },
      });
    const fapiClient = { request };
    const clerk = { clerkjs: { getFapiClient: () => fapiClient } };

    const getLastFailure = observeClerkRelayTokenRequests(clerk, "t3-relay");

    await fapiClient.request({ method: "POST", path: "/me/sessions/sess_1/tokens/t3-relay" });
    expect(getLastFailure()).toEqual({
      stage: "http",
      status: 429,
      retryAfterSeconds: 15,
      message: "HTTP 429 (retry after 15s)",
    });

    await fapiClient.request({ method: "POST", path: "/me/sessions/sess_1/tokens/t3-relay" });
    expect(getLastFailure()).toBeNull();
  });

  it("leaves non-relay Clerk requests untouched and does not stack wrappers", async () => {
    let seenSignal: AbortSignal | null | undefined;
    const rawRequest = vi.fn(async (init: MockRequestInit) => {
      seenSignal = init.signal;
      return { ok: false, status: 502, statusText: "Bad Gateway" };
    });
    const fapiClient = { request: rawRequest };
    const clerk = { getFapiClient: () => fapiClient };

    const first = observeClerkRelayTokenRequests(clerk, "t3-relay");
    const wrappedOnce = fapiClient.request;
    const second = observeClerkRelayTokenRequests(clerk, "t3-relay");
    expect(fapiClient.request).toBe(wrappedOnce);

    await fapiClient.request({ method: "GET", path: "/client" });
    expect(seenSignal).toBeUndefined();
    expect(first()).toBeNull();
    expect(second()).toBeNull();

    await fapiClient.request({ method: "POST", path: "/me/sessions/sess_1/tokens/other-template" });
    expect(second()).toBeNull();
  });

  it("aborts hung browser/Electron token fetches without an existing signal and records timeout", async () => {
    vi.useFakeTimers();
    const fapiClient = {
      request: vi.fn(
        (init: MockRequestInit) =>
          new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => {
              reject(
                new Error(
                  `Clerk: Network error at "https://clerk.t3.codes/v1/client/sessions/sess_1/tokens/t3-relay?debug=skip_cache" - ${String(init.signal?.reason)}. Please try again.`,
                ),
              );
            });
          }),
      ),
    };
    const clerk = { getFapiClient: () => fapiClient };
    const getLastFailure = observeClerkRelayTokenRequests(clerk, "t3-relay", {
      fetchTimeoutMs: 500,
    });

    const pending = fapiClient
      .request({ method: "POST", path: "/me/sessions/sess_1/tokens/t3-relay" })
      .catch((error) => error);
    await vi.advanceTimersByTimeAsync(500);
    await pending;

    expect(getLastFailure()).toMatchObject({
      stage: "timeout",
      message: "Clerk session token request timed out after 500ms",
    });
  });

  it("preserves an existing caller AbortSignal without adding a second timer", async () => {
    const existingController = new AbortController();
    let passedSignal: AbortSignal | null | undefined;
    const fapiClient = {
      request: vi.fn(async (init: MockRequestInit) => {
        passedSignal = init.signal;
        return { ok: true, status: 200 };
      }),
    };
    observeClerkRelayTokenRequests({ getFapiClient: () => fapiClient }, "t3-relay", {
      fetchTimeoutMs: 500,
    });

    await fapiClient.request({
      method: "POST",
      path: "/me/sessions/sess_1/tokens/t3-relay",
      signal: existingController.signal,
    });
    expect(passedSignal).toBe(existingController.signal);
  });

  it("classifies Electron token-cache IPC hangs as storage failures and sanitizes secrets/query strings", async () => {
    const ipcError = new Error(
      "Error invoking remote method 'clerk:token-cache:get': Error: Timed out during Clerk token storage getItem after 3500ms (OS keychain may be locked or waiting for authorization).",
    );
    const fapiClient = {
      request: vi.fn().mockRejectedValueOnce(ipcError),
    };
    const getLastFailure = observeClerkRelayTokenRequests(
      { getFapiClient: () => fapiClient },
      "t3-relay",
    );

    await expect(
      fapiClient.request({ method: "POST", path: "/me/sessions/sess_1/tokens/t3-relay" }),
    ).rejects.toThrow("Clerk token storage getItem");

    const failure = getLastFailure();
    expect(failure).toMatchObject({
      stage: "storage",
      message:
        "Timed out during Clerk token storage getItem after 3500ms (OS keychain may be locked or waiting for authorization).",
    });
    expect(formatClerkTokenFailureDetail(failure!)).toContain("Clerk token storage getItem");

    expect(
      sanitizeClerkTokenFailureMessage(
        'Clerk: Network error at "https://clerk.t3.codes/v1/client/sessions/sess_123/tokens/t3-relay?__clerk_db_jwt=secret" - TypeError: Failed to fetch. Please try again.',
      ),
    ).toBe("TypeError: Failed to fetch");

    expect(
      classifyClerkTokenFailure(
        new Error("Proxy failed for https://clerk.t3.codes/v1?secret=1 Bearer eyJabc"),
      ).message,
    ).toBe("Proxy failed for https://clerk.t3.codes/v1 Bearer [redacted]");
  });
});
