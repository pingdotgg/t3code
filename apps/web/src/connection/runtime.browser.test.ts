import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { environmentCatalog } from "./catalog";
import { __resetPlatformRegistrationsForTests } from "./platform";
import { connectionAtomRuntime } from "./runtime";

function visit(path: string): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", path);
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

/** A desktop-local backend whose first session was replaced by another desktop-bootstrap exchange. */
function stubBackendWithReplacedFirstSession(credentialFailureReason?: "session_revoked") {
  const tickets: Array<string | null> = [];
  let exchanges = 0;
  let bootstrapToken = "bootstrap-token";
  const bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "win32",
    getConnectionCatalog: async () => null,
    setConnectionCatalog: async () => true,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [
      {
        id: "wsl:test",
        label: "WSL",
        runningDistro: "test",
        httpBaseUrl: "http://wsl.example.test/",
        wsBaseUrl: "ws://wsl.example.test/",
        bootstrapToken,
      },
    ],
  } as unknown as DesktopBridge);
  const fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.host !== "wsl.example.test") return new Response(null, { status: 404 });
    if (url.pathname === "/.well-known/t3/environment") {
      return Response.json({
        environmentId: "environment-wsl",
        label: "WSL",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      });
    }
    if (url.pathname === "/oauth/token") {
      exchanges += 1;
      return Response.json({
        access_token: `bearer-${exchanges}`,
        issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
        token_type: "Bearer",
        expires_in: 3_600,
        scope: AuthStandardClientScopes.join(" "),
      });
    }
    if (url.pathname.startsWith("/api/auth/websocket-ticket")) {
      tickets.push(request.headers.get("authorization"));
    }
    return Response.json(
      {
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        ...(credentialFailureReason === undefined ? {} : { credentialFailureReason }),
        traceId: "trace-test",
      },
      { status: 401 },
    );
  });
  return {
    tickets,
    exchanges: () => exchanges,
    rotateBootstrapToken: () => {
      bootstrapToken = "bootstrap-token-rotated";
    },
    [Symbol.dispose]: () => {
      __resetPlatformRegistrationsForTests();
      fetch[Symbol.dispose]();
      bridge[Symbol.dispose]();
    },
  };
}

describe("connectionAtomRuntime", () => {
  it("exchanges the bootstrap token again after the backend revokes a desktop-local session", async () => {
    using _timers = fakeTimers();
    using backend = stubBackendWithReplacedFirstSession();
    const registry = AtomRegistry.make();
    using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
    await vi.waitFor(() => expect(backend.tickets).toContain("Bearer bearer-1"));
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(() =>
      expect(new Set(backend.tickets).size, "distinct bearers presented").toBeGreaterThan(1),
    );
  });

  it("signs in to a desktop-local backend that revoked the session only on Reconnect", async () => {
    using _timers = fakeTimers();
    using backend = stubBackendWithReplacedFirstSession("session_revoked");
    const registry = AtomRegistry.make();
    using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
    await vi.waitFor(() => expect(backend.tickets).toContain("Bearer bearer-1"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(backend.exchanges()).toBe(1);

    await runAtomCommand(
      registry,
      environmentCatalog.retryNow,
      EnvironmentId.make("environment-wsl"),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(backend.tickets).toContain("Bearer bearer-2"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(backend.exchanges()).toBe(2);
  });

  it("signs in to a desktop-local backend that revoked the session when the bootstrap token rotates", async () => {
    using _timers = fakeTimers();
    using backend = stubBackendWithReplacedFirstSession("session_revoked");
    const registry = AtomRegistry.make();
    using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
    await vi.waitFor(() => expect(backend.tickets).toContain("Bearer bearer-1"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(backend.exchanges()).toBe(1);

    backend.rotateBootstrapToken();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(backend.tickets).toContain("Bearer bearer-2"));
    expect(backend.exchanges()).toBe(2);
  });

  it("shares one desktop-local session between two connection runtimes on a page", async () => {
    using _timers = fakeTimers();
    using backend = stubBackendWithReplacedFirstSession("session_revoked");
    const first = AtomRegistry.make();
    const second = AtomRegistry.make();
    using _first = { [Symbol.dispose]: first.mount(connectionAtomRuntime) };
    using _second = { [Symbol.dispose]: second.mount(connectionAtomRuntime) };
    await vi.waitFor(() =>
      expect(backend.tickets.filter((ticket) => ticket === "Bearer bearer-1").length).toBe(2),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    expect(backend.exchanges()).toBe(1);
  });

  it("connects to no environment on the guest page", async () => {
    using _page = visit("/guest?share=share-1");
    using socket = vi.spyOn(window, "WebSocket");
    const registry = AtomRegistry.make();
    using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
    await vi.waitFor(() => {
      const result = registry.get(connectionAtomRuntime);
      expect(AsyncResult.isFailure(result) && String(Cause.squash(result.cause))).toContain(
        "The guest page has no environment connection.",
      );
    });
    expect(socket).not.toHaveBeenCalled();
  });
});
