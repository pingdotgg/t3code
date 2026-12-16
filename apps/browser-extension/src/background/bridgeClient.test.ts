import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { BrowserApi, BrowserStorageArea } from "../shared/browserApi.ts";
import { BridgeClient } from "./bridgeClient.ts";
import { PolicyGate } from "./policyGate.ts";

const OPEN = 1;

class FakeSocket {
  static readonly instances: FakeSocket[] = [];
  readonly url: string;
  readyState = OPEN;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (...args: never[]) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener as unknown as (event: unknown) => void);
    this.listeners.set(type, listeners);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit("close", {});
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const createStorage = (): BrowserStorageArea & { readonly data: Map<string, unknown> } => {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(keys) {
      if (keys === null || keys === undefined) return Object.fromEntries(data);
      const wanted = typeof keys === "string" ? [keys] : [...keys];
      return Object.fromEntries(
        wanted.flatMap((key) => (data.has(key) ? [[key, data.get(key)]] : [])),
      );
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) data.set(key, value);
    },
    async remove(keys) {
      for (const key of typeof keys === "string" ? [keys] : keys) data.delete(key);
    },
  };
};

interface Options {
  readonly ticketStatus?: number;
  readonly requestContext?: (request: { operation: string }) => Record<string, unknown>;
  readonly dispatch?: () => Promise<unknown>;
  readonly onDisconnect?: () => void;
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const setup = (options: Options = {}) => {
  const storage = createStorage();
  const dispatch = vi.fn(options.dispatch ?? (async () => ({ done: true })));
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
      const path = new URL(String(input)).pathname;
      if (path === "/oauth/token") return jsonResponse({ access_token: "access-token" });
      if (path === "/api/auth/websocket-ticket/media") {
        return options.ticketStatus === undefined
          ? jsonResponse({ ticket: "ticket-1", expiresAt: "2030-01-01T00:00:00.000Z" })
          : jsonResponse({}, options.ticketStatus);
      }
      return jsonResponse({}, 404);
    },
  );
  const basePolicy = new PolicyGate();
  const client = new BridgeClient({
    api: {
      storage: { local: storage },
      runtime: { getURL: (path: string) => path, onMessage: { addListener: () => undefined } },
    } as unknown as BrowserApi,
    policy: basePolicy,
    supportedOperations: new Set([
      "status",
      "open",
      "navigate",
      "snapshot",
      "click",
      "type",
      "press",
      "scroll",
      "hover",
      "select",
      "evaluate",
      "waitFor",
      "run",
      "handoff",
      "close",
    ]),
    dispatch,
    requestContext: (request) =>
      (options.requestContext?.(request) ?? {}) as {
        url?: string;
        containerId?: string;
        currentUrl?: string | null;
      },
    containers: async () => [{ id: "firefox-container-1", name: "T3 Agent" }],
    onViewerState: vi.fn(),
    ...(options.onDisconnect === undefined ? {} : { onDisconnect: options.onDisconnect }),
    fetchImpl: fetchMock as unknown as typeof fetch,
    WebSocketImpl: FakeSocket,
  });
  return { client, storage, dispatch, fetchMock };
};

const messagesOf = (socket: FakeSocket): Array<Record<string, unknown>> =>
  socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);

const connect = async (client: BridgeClient): Promise<FakeSocket> => {
  await client.pair("t3.test", "PAIRING-CODE");
  const socket = FakeSocket.instances.at(-1);
  if (socket === undefined) throw new Error("No bridge socket was opened.");
  socket.emit("open", {});
  await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));
  return socket;
};

beforeEach(() => {
  FakeSocket.instances.length = 0;
});

describe("BridgeClient", () => {
  it("exchanges a pairing code, mints a ticket, and sends bridge.hello", async () => {
    const { client, storage, fetchMock } = setup({});
    const socket = await connect(client);

    expect(client.state).toBe("connecting");
    const tokenBody = String(fetchMock.mock.calls[0]?.[1]?.body);
    expect(tokenBody).toContain(
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange",
    );
    expect(tokenBody).toContain("subject_token=PAIRING-CODE");
    expect(tokenBody).toContain("scope=browser-bridge%3Aconnect");
    expect(socket.url).toBe("wss://t3.test/api/browser-bridge/ws?wsTicket=ticket-1");
    expect(storage.data.get("t3.bridge.credentials")).toMatchObject({
      serverUrl: "https://t3.test",
      accessToken: "access-token",
    });

    const hello = messagesOf(socket)[0]!;
    expect(hello).toMatchObject({
      type: "bridge.hello",
      browserName: "Zen Browser",
      containers: [{ id: "firefox-container-1", name: "T3 Agent" }],
    });
    expect(typeof hello.bridgeId).toBe("string");
    expect(hello.supportedOperations).toContain("snapshot");

    socket.emit("message", {
      data: JSON.stringify({
        type: "bridge.welcome",
        backendId: "ext:bridge",
        environmentId: "environment",
      }),
    });
    expect(client.state).toBe("connected");
  });

  it("answers bridge.ping with bridge.pong", async () => {
    const { client } = setup({});
    const socket = await connect(client);
    socket.emit("message", { data: JSON.stringify({ type: "bridge.ping" }) });
    await vi.waitFor(() =>
      expect(messagesOf(socket).some((message) => message.type === "bridge.pong")).toBe(true),
    );
  });

  it("dispatches a supported request and returns its result", async () => {
    const { client, dispatch } = setup({
      dispatch: async () => ({ clicked: true }),
      requestContext: () => ({ currentUrl: "https://example.com" }),
    });
    const socket = await connect(client);
    socket.emit("message", {
      data: JSON.stringify({
        type: "bridge.request",
        requestId: "req-1",
        threadId: "thread",
        tabId: "tab",
        operation: "click",
        input: { selector: "#save" },
        timeoutMs: 5_000,
      }),
    });
    await vi.waitFor(() => {
      const response = messagesOf(socket).find((message) => message.requestId === "req-1");
      expect(response).toMatchObject({
        type: "bridge.response",
        ok: true,
        result: { clicked: true },
      });
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("rejects operations the extension does not advertise", async () => {
    const { client, dispatch } = setup({});
    const socket = await connect(client);
    socket.emit("message", {
      data: JSON.stringify({
        type: "bridge.request",
        requestId: "req-2",
        threadId: "thread",
        tabId: "tab",
        operation: "recordingStart",
        input: {},
        timeoutMs: 5_000,
      }),
    });
    await vi.waitFor(() => {
      const response = messagesOf(socket).find((message) => message.requestId === "req-2");
      expect(response).toMatchObject({
        ok: false,
        error: { _tag: "PreviewAutomationUnsupportedClientError" },
      });
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("refuses a request whose page the local policy blocks", async () => {
    const { client, dispatch } = setup({
      requestContext: () => ({ url: "https://vault.bitwarden.com/login" }),
    });
    const socket = await connect(client);
    socket.emit("message", {
      data: JSON.stringify({
        type: "bridge.request",
        requestId: "req-3",
        threadId: "thread",
        tabId: "tab",
        operation: "navigate",
        input: { url: "https://vault.bitwarden.com/login" },
        timeoutMs: 5_000,
      }),
    });
    await vi.waitFor(() => {
      const response = messagesOf(socket).find((message) => message.requestId === "req-3");
      expect(response).toMatchObject({
        ok: false,
        error: { _tag: "PreviewAutomationExecutionError" },
      });
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("stops reconnecting and clears credentials when the ticket is no longer accepted", async () => {
    vi.useFakeTimers();
    try {
      const { client, storage, fetchMock } = setup({ ticketStatus: 401 });
      await client.pair("t3.test", "PAIRING-CODE");
      expect(client.state).toBe("revoked");
      expect(FakeSocket.instances).toHaveLength(0);
      expect(storage.data.has("t3.bridge.credentials")).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(FakeSocket.instances).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("notifies onDisconnect when the socket closes or the client disconnects", async () => {
    const onDisconnect = vi.fn();
    const { client } = setup({ onDisconnect });
    const socket = await connect(client);
    socket.emit("close", {});
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    await client.disconnect();
    expect(onDisconnect).toHaveBeenCalledTimes(2);
  });

  it("aborts in-flight requests when the kill switch flips", async () => {
    let resolveDispatch: (() => void) | undefined;
    const { client, dispatch } = setup({
      dispatch: () =>
        new Promise((resolve) => {
          resolveDispatch = () => resolve({ done: true });
        }),
      requestContext: () => ({ currentUrl: "https://example.com" }),
    });
    const socket = await connect(client);
    socket.emit("message", {
      data: JSON.stringify({
        type: "bridge.request",
        requestId: "req-4",
        threadId: "thread",
        tabId: "tab",
        operation: "click",
        input: { selector: "#save" },
        timeoutMs: 5_000,
      }),
    });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());

    client.abortPending("Agent operations are paused.");
    resolveDispatch?.();

    await vi.waitFor(() => {
      const response = messagesOf(socket).find((message) => message.requestId === "req-4");
      expect(response).toMatchObject({
        ok: false,
        error: { _tag: "PreviewAutomationControlInterruptedError" },
      });
    });
  });
});
