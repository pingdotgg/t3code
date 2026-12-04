import {
  type DesktopBridge,
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { __resetDesktopPrimaryAuthForTests } from "../environments/primary/desktopAuth";
import { subscribeWorkspaceMcpEvents, workspaceMcpFetch } from "./workspaceMcpHttp";

// The real module builds the connection runtime; these tests only choose where a request goes.
const connected = vi.hoisted(() => ({
  environmentId: null as string | null,
  hasPrimary: true,
  authorize: vi.fn(),
}));
vi.mock("./workspaceMcpEnvironment", () => ({
  readWorkspaceMcpEnvironmentId: () => connected.environmentId,
  hasPrimaryEnvironment: () => connected.hasPrimary,
  authorizeWorkspaceMcpRequest: connected.authorize,
}));

const RELAY_ENVIRONMENT_ID = EnvironmentId.make("environment-relay");
const RELAY_ORIGIN = "https://prod-0123abcd.example.test";

/** A relay connection: each request gets its own DPoP proof, and a refused token renews once. */
const connectRelayEnvironment = () => {
  connected.environmentId = RELAY_ENVIRONMENT_ID;
  connected.authorize.mockImplementation(
    async (_environmentId: string, input: { path: string; rejectedAccessToken?: string }) => {
      const token = input.rejectedAccessToken === undefined ? "relay-token" : "renewed-token";
      return {
        url: `${RELAY_ORIGIN}${input.path}`,
        headers: { authorization: `DPoP ${token}`, dpop: `proof-for-${token}` },
        sendsCookies: false,
        accessToken: token,
      };
    },
  );
};

const hostedWindow = {
  location: {
    href: "https://dashboard.example.test/pages/plana-mallar",
    origin: "https://dashboard.example.test",
  },
};

const browserWindow = {
  location: { href: "http://127.0.0.1:3773/pages/plana-mallar", origin: "http://127.0.0.1:3773" },
};

const desktopWindow = {
  location: { href: "t3code://app/pages/plana-mallar", origin: "t3code://app" },
  desktopBridge: {
    getLocalEnvironmentBootstraps: () => [
      {
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        label: "Local environment",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
        bootstrapToken: "desktop-bootstrap-token",
      },
    ],
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBearerToken: () => Promise.resolve("desktop-bearer-token"),
  } as unknown as DesktopBridge,
};

const stubWindow = (value: object) =>
  Object.defineProperty(globalThis, "window", { configurable: true, value });

const sentRequest = (fetchMock: ReturnType<typeof vi.fn>, call = 0) =>
  new Request(fetchMock.mock.calls[call]?.[0], fetchMock.mock.calls[call]?.[1]);

describe("workspace MCP app requests", { concurrent: false }, () => {
  afterEach(() => {
    connected.environmentId = null;
    connected.authorize.mockReset();
    __resetDesktopPrimaryAuthForTests();
    Reflect.deleteProperty(globalThis, "window");
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("sends the session cookie to the page origin in a browser", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    stubWindow(browserWindow);

    await workspaceMcpFetch("/api/workspace-mcp-apps/ui?slug=plana-mallar&w=w1");

    const request = sentRequest(fetchMock);
    expect(request.url).toBe(
      "http://127.0.0.1:3773/api/workspace-mcp-apps/ui?slug=plana-mallar&w=w1",
    );
    expect(request.credentials).toBe("include");
    expect(request.headers.get("authorization")).toBeNull();
  });

  it("sends the desktop bearer token, without cookies, to the desktop server", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    stubWindow(desktopWindow);

    await workspaceMcpFetch("/api/workspace-mcp-apps/call-tool", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    const request = sentRequest(fetchMock);
    expect(request.url).toBe("http://127.0.0.1:3773/api/workspace-mcp-apps/call-tool");
    expect(request.credentials).toBe("omit");
    expect(request.headers.get("authorization")).toBe("Bearer desktop-bearer-token");
    expect(request.headers.get("content-type")).toBe("application/json");
  });

  it("reads desktop events with the bearer token and reconnects when the stream ends", async () => {
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"type":"connected"}\n\nda'));
              controller.enqueue(encoder.encode('ta: {"type":"resources_changed"}\n\n'));
              controller.close();
            },
          }),
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers();
    stubWindow(desktopWindow);
    const received: Array<string> = [];
    const onError = vi.fn();

    subscribeWorkspaceMcpEvents((data) => received.push(data), onError);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(received).toEqual(['{"type":"connected"}', '{"type":"resources_changed"}']);
    const request = sentRequest(fetchMock as unknown as ReturnType<typeof vi.fn>);
    expect(request.url).toBe("http://127.0.0.1:3773/api/workspace-mcp-apps/events");
    expect(request.credentials).toBe("omit");
    expect(request.headers.get("authorization")).toBe("Bearer desktop-bearer-token");

    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("sends a hosted request to the connected environment with that connection's proof", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    stubWindow(hostedWindow);
    connectRelayEnvironment();

    await workspaceMcpFetch("/api/workspace-mcp-apps/call-tool", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    expect(connected.authorize).toHaveBeenCalledWith(RELAY_ENVIRONMENT_ID, {
      method: "POST",
      path: "/api/workspace-mcp-apps/call-tool",
    });
    const request = sentRequest(fetchMock);
    expect(request.url).toBe(`${RELAY_ORIGIN}/api/workspace-mcp-apps/call-tool`);
    expect(request.credentials).toBe("omit");
    expect(request.headers.get("authorization")).toBe("DPoP relay-token");
    expect(request.headers.get("dpop")).toBe("proof-for-relay-token");
    expect(request.headers.get("content-type")).toBe("application/json");
  });

  it("renews a token the connected environment refuses, once", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("{}", { status: 401 })));
    vi.stubGlobal("fetch", fetchMock);
    stubWindow(hostedWindow);
    connectRelayEnvironment();

    const res = await workspaceMcpFetch("/api/workspace-mcp-apps/pages?refresh=1");

    expect(res.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(connected.authorize).toHaveBeenLastCalledWith(RELAY_ENVIRONMENT_ID, {
      method: "GET",
      path: "/api/workspace-mcp-apps/pages?refresh=1",
      rejectedAccessToken: "relay-token",
    });
    const retried = sentRequest(fetchMock as unknown as ReturnType<typeof vi.fn>, 1);
    expect(retried.url).toBe(`${RELAY_ORIGIN}/api/workspace-mcp-apps/pages?refresh=1`);
    expect(retried.headers.get("authorization")).toBe("DPoP renewed-token");
  });

  it("reads a connected environment's events with fetch, since EventSource sends no headers", async () => {
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"type":"connected"}\n\n'));
              controller.close();
            },
          }),
        ),
      ),
    );
    const eventSource = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("EventSource", eventSource);
    vi.useFakeTimers();
    stubWindow(hostedWindow);
    connectRelayEnvironment();
    const received: Array<string> = [];
    const onError = vi.fn();

    subscribeWorkspaceMcpEvents((data) => received.push(data), onError);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));

    expect(received).toEqual(['{"type":"connected"}']);
    expect(eventSource).not.toHaveBeenCalled();
    const request = sentRequest(fetchMock as unknown as ReturnType<typeof vi.fn>);
    expect(request.url).toBe(`${RELAY_ORIGIN}/api/workspace-mcp-apps/events`);
    expect(request.credentials).toBe("omit");
    expect(request.headers.get("dpop")).toBe("proof-for-relay-token");
  });

  it("waits for an environment in the hosted app instead of opening a stream on the page origin", async () => {
    const fetchMock = vi.fn();
    const eventSource = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("EventSource", eventSource);
    vi.useFakeTimers();
    stubWindow(hostedWindow);
    connected.environmentId = null;
    connected.hasPrimary = false;
    const onError = vi.fn();

    subscribeWorkspaceMcpEvents(() => undefined, onError);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));

    expect(eventSource).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    connected.hasPrimary = true;
  });
});
