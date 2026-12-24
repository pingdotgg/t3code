import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentAuthCredentialFailureReason } from "@t3tools/contracts/environmentHttp";
import { type DesktopBridge, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { __resetDesktopPrimaryAuthForTests } from "../environments/primary/desktopAuth";
import { environmentCatalog } from "./catalog";
import { connectionAtomRuntime } from "./runtime";

function visit(path: string): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", path);
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

/** A desktop-local backend that refuses every session, giving `credentialFailureReason`. */
function stubBackendRefusingSessions(
  id: string,
  credentialFailureReason: EnvironmentAuthCredentialFailureReason,
) {
  const tickets: Array<string | null> = [];
  let exchanges = 0;
  let primaryBearer: string | undefined;
  const bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "win32",
    getConnectionCatalog: async () => null,
    setConnectionCatalog: async () => true,
    getLocalEnvironmentEnabled: () => true,
    // Electron exchanges the primary backend's bootstrap token itself and keeps the bearer.
    getLocalEnvironmentBearerToken: async (refusedToken?: string) => {
      if (id !== PRIMARY_LOCAL_ENVIRONMENT_ID) return "windows-bearer";
      if (primaryBearer === undefined || primaryBearer === refusedToken) {
        exchanges += 1;
        primaryBearer = `bearer-${exchanges}`;
      }
      return primaryBearer;
    },
    getLocalEnvironmentBootstraps: () => [
      {
        id,
        label: "WSL",
        runningDistro: "test",
        httpBaseUrl: "http://wsl.example.test/",
        wsBaseUrl: "ws://wsl.example.test/",
        bootstrapToken: "bootstrap-token",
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
        credentialFailureReason,
        traceId: "trace-test",
      },
      { status: 401 },
    );
  });
  return {
    tickets,
    [Symbol.dispose]: () => {
      fetch[Symbol.dispose]();
      bridge[Symbol.dispose]();
      __resetDesktopPrimaryAuthForTests();
    },
  };
}

describe("connectionAtomRuntime", () => {
  it.each([
    ["WSL beside Windows", "wsl:test"],
    ["WSL only", PRIMARY_LOCAL_ENVIRONMENT_ID],
  ])(
    "signs in again after another sign-in replaced a desktop-local session: %s",
    async (_name, id) => {
      using _timers = fakeTimers();
      using backend = stubBackendRefusingSessions(id, "session_replaced");
      const registry = AtomRegistry.make();
      using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
      await vi.waitFor(() => expect(backend.tickets).toContain("Bearer bearer-1"));
      await vi.advanceTimersByTimeAsync(120_000);
      await vi.waitFor(() =>
        expect(new Set(backend.tickets).size, "distinct bearers presented").toBeGreaterThan(1),
      );

      // This backend refuses every bearer, as when another copy of the app keeps signing in.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(new Set(backend.tickets).size, "bearers without a user request").toBe(2);

      void runAtomCommand(
        registry,
        environmentCatalog.retryNow,
        EnvironmentId.make("environment-wsl"),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(backend.tickets).toContain("Bearer bearer-3"));
    },
  );

  it.each([
    ["WSL beside Windows", "wsl:test"],
    ["WSL only", PRIMARY_LOCAL_ENVIRONMENT_ID],
  ])("stays signed out after someone revokes a desktop-local session: %s", async (_name, id) => {
    using _timers = fakeTimers();
    using backend = stubBackendRefusingSessions(id, "session_revoked");
    const registry = AtomRegistry.make();
    using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
    await vi.waitFor(() => expect(backend.tickets).toContain("Bearer bearer-1"));
    await vi.advanceTimersByTimeAsync(30_000);
    const beforeRetry = backend.tickets.length;
    void runAtomCommand(
      registry,
      environmentCatalog.retryNow,
      EnvironmentId.make("environment-wsl"),
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(backend.tickets.length).toBeGreaterThan(beforeRetry));
    expect(new Set(backend.tickets)).toEqual(new Set(["Bearer bearer-1"]));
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
