import { type DesktopBridge, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { __resetDesktopPrimaryAuthForTests } from "../environments/primary/desktopAuth";
import { subscribeWorkspaceMcpEvents, workspaceMcpFetch } from "./workspaceMcpHttp";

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
});
