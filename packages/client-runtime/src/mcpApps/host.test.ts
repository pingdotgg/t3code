import { describe, expect, it } from "vite-plus/test";

import {
  makeMcpAppHost,
  McpAppHostRefusal,
  type McpAppHostContext,
  type McpAppToolApproval,
} from "./host.ts";

const app = {
  attachmentId: "thread-1-app",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
  csp: { connectDomains: ["https://api.weather.test"] },
};

const context = (
  theme: "light" | "dark" = "dark",
  displayMode: "inline" | "fullscreen" = "inline",
): McpAppHostContext => ({
  theme,
  styles: { variables: { "--color-background-primary": theme === "dark" ? "#000" : "#fff" } },
  displayMode,
  availableDisplayModes: ["inline", "fullscreen"],
  containerDimensions: { width: 600, maxHeight: 2000 },
  platform: "web",
});

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve)).then(() => undefined);

const initialize = (
  host: ReturnType<typeof makeMcpAppHost>,
  appCapabilities: Record<string, unknown> = {},
) => {
  host.receive({
    jsonrpc: "2.0",
    id: "init",
    method: "ui/initialize",
    params: { appCapabilities },
  });
  host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
};

function setup(overrides: Partial<Parameters<typeof makeMcpAppHost>[0]> = {}) {
  const sent: Array<Record<string, unknown>> = [];
  let theme: "light" | "dark" = "dark";
  let mode: "inline" | "fullscreen" = "inline";
  const host = makeMcpAppHost({
    app,
    hostVersion: "1.0.0",
    post: (message) => sent.push(message as Record<string, unknown>),
    hostContext: () => context(theme, mode),
    callTool: async (input) => ({ content: [{ type: "text", text: `called ${input.name}` }] }),
    readResource: async () => ({ contents: [] }),
    openLink: async () => undefined,
    sendMessage: async () => undefined,
    updateModelContext: async () => undefined,
    requestDisplayMode: async (next) => {
      mode = next === "fullscreen" ? "fullscreen" : "inline";
      return mode;
    },
    downloadFile: async () => undefined,
    onRequestTeardown: () => undefined,
    onSizeChanged: () => undefined,
    ...overrides,
  });
  return {
    host,
    sent,
    setTheme: (next: "light" | "dark") => {
      theme = next;
    },
  };
}

describe("makeMcpAppHost", () => {
  it("declines queued approval when the client has no approval UI", async () => {
    const { host, sent } = setup({
      callTool: async ({ name, requestApproval }) => {
        if (!(await requestApproval(name, "{}"))) {
          throw new McpAppHostRefusal({ message: "Approval declined." });
        }
        return { content: [] };
      },
    });
    host.receive({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "edit" } });
    await flush();

    expect(sent).toEqual([
      { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Approval declined." } },
    ]);
  });

  it("clears pending tool approvals when the app is disposed", async () => {
    const approvals: Array<McpAppToolApproval | null> = [];
    const executed: Array<string> = [];
    const { host } = setup({
      onToolApprovalChanged: (approval) => approvals.push(approval),
      toolGrants: { has: () => false, allow: () => undefined },
      callTool: async ({ name, requestApproval }) => {
        if (await requestApproval(name, "{}")) executed.push(name);
        return { content: [] };
      },
    });
    for (const name of ["first", "second"]) {
      host.receive({ jsonrpc: "2.0", id: name, method: "tools/call", params: { name } });
    }
    expect(approvals.map((approval) => approval?.title)).toEqual(["first"]);
    host.dispose();
    approvals[0]!.respond("conversation");
    await flush();

    expect(approvals).toEqual([expect.objectContaining({ title: "first" }), null]);
    expect(executed).toEqual([]);
  });

  it("allows queued and future calls to the granted tool while other tools still need approval", async () => {
    const approvals: Array<McpAppToolApproval | null> = [];
    const executed: Array<string> = [];
    const granted = new Set<string>();
    const { host } = setup({
      onToolApprovalChanged: (approval) => approvals.push(approval),
      toolGrants: { has: (name) => granted.has(name), allow: (name) => granted.add(name) },
      callTool: async ({ name, requestApproval }) => {
        if (await requestApproval(name, "{}")) executed.push(name);
        return { content: [] };
      },
    });
    const call = (id: number, name: string) =>
      host.receive({ jsonrpc: "2.0", id, method: "tools/call", params: { name } });
    call(1, "list");
    call(2, "edit");
    call(3, "list");
    approvals[0]!.respond("conversation");
    call(4, "list");
    await flush();

    expect(executed).toEqual(["list", "list", "list"]);
    expect(approvals.map((approval) => approval?.title)).toEqual(["list", "edit"]);
    expect([...granted]).toEqual(["list"]);
  });

  it("initializes, then replays the tool input and result after initialized", () => {
    const { host, sent } = setup();
    host.setToolCall({
      arguments: { city: "Oslo" },
      result: { content: [{ type: "text", text: "Sunny" }] },
    });
    host.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: { protocolVersion: "2026-01-26", appInfo: { name: "a", version: "1" } },
    });
    expect(sent[0]).toMatchObject({
      id: 1,
      result: {
        protocolVersion: "2026-01-26",
        hostCapabilities: { serverTools: {}, sandbox: { csp: app.csp } },
        hostContext: { theme: "dark", displayMode: "inline" },
      },
    });
    expect(sent).toHaveLength(1);

    host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    expect(sent.slice(1)).toEqual([
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { city: "Oslo" } },
      },
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { content: [{ type: "text", text: "Sunny" }] },
      },
    ]);
  });

  it("drops null fields providers report, which the MCP Apps SDK rejects", async () => {
    const { host, sent } = setup({
      callTool: async () => ({ content: [], structuredContent: null, _meta: null }),
    });
    host.receive({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    host.setToolCall({
      arguments: {},
      result: {
        content: [{ type: "text", text: "t" }],
        structuredContent: { time: "t" },
        _meta: null,
      },
    });
    host.receive({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get-time" } });
    await flush();
    expect(sent.find((m) => m.method === "ui/notifications/tool-result")?.params).toEqual({
      content: [{ type: "text", text: "t" }],
      structuredContent: { time: "t" },
    });
    expect(sent.find((m) => m.id === 2)?.result).toEqual({ content: [] });
  });

  it("delivers results whose stored image blocks lost their bytes, which the MCP Apps SDK rejects", async () => {
    const { host, sent } = setup({
      callTool: async () => ({
        content: [
          { type: "text", text: "rendered" },
          { type: "image", mimeType: "image/png", sizeBytes: 300 },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        structuredContent: { rendered: true },
      }),
    });
    initialize(host);
    host.setToolCall({
      arguments: {},
      result: {
        content: [
          { type: "text", text: "Chart ready" },
          { type: "image", source: { type: "base64", media_type: "image/png", sizeBytes: 300 } },
          { type: "text", text: "[Image: source: /tmp/chart.png]" },
        ],
        structuredContent: { chart: "sales" },
      },
    });
    host.receive({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "render" } });
    await flush();

    const notified = sent.find((m) => m.method === "ui/notifications/tool-result")?.params as {
      content: ReadonlyArray<unknown>;
      structuredContent: unknown;
    };
    expect(notified.structuredContent).toEqual({ chart: "sales" });
    expect(notified.content).toContainEqual({ type: "text", text: "Chart ready" });
    expect(notified.content).not.toContainEqual(expect.objectContaining({ type: "image" }));

    const answered = sent.find((m) => m.id === 2)?.result as {
      content: ReadonlyArray<unknown>;
      structuredContent: unknown;
    };
    expect(answered.structuredContent).toEqual({ rendered: true });
    expect(answered.content).toEqual([
      { type: "text", text: "rendered" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
    ]);
  });

  it("sends a later result for a call that had none, without repeating its input", () => {
    const { host, sent } = setup();
    initialize(host);
    sent.length = 0;
    host.setToolCall({ arguments: { city: "Oslo" }, result: undefined });
    host.setToolCall({
      arguments: { city: "Oslo" },
      result: { content: [{ type: "text", text: "Sunny" }] },
    });
    host.setToolCall({
      arguments: { city: "Bergen" },
      result: { content: [{ type: "text", text: "Rain" }] },
    });
    expect(sent).toEqual([
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { city: "Oslo" } },
      },
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { content: [{ type: "text", text: "Sunny" }] },
      },
    ]);
  });

  it("accepts ui/message as one text block or the SDK's block array", async () => {
    const messages: Array<string> = [];
    const { host, sent } = setup({ sendMessage: async (text) => void messages.push(text) });
    host.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/message",
      params: { role: "user", content: { type: "text", text: "one" } },
    });
    host.receive({
      jsonrpc: "2.0",
      id: 2,
      method: "ui/message",
      params: { role: "user", content: [{ type: "text", text: "two" }] },
    });
    host.receive({
      jsonrpc: "2.0",
      id: 3,
      method: "ui/message",
      params: { role: "user", content: [{ type: "image", data: "x" }] },
    });
    host.receive({
      jsonrpc: "2.0",
      id: 4,
      method: "ui/message",
      params: { role: "user", content: { type: "text", text: "   " } },
    });
    await flush();
    expect(messages).toEqual(["one", "two"]);
    expect(sent.find((m) => m.id === 3)?.error).toMatchObject({ code: -32602 });
    expect(sent.find((m) => m.id === 4)?.error).toMatchObject({ code: -32602 });
  });

  it("catches the app up on context that changed while it was initializing", () => {
    const { host, sent, setTheme } = setup();
    host.receive({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    setTheme("light");
    host.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(sent.at(-1)).toEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "light", styles: context("light").styles },
    });
  });

  it("proxies tools/call and reports a refusal as a JSON-RPC error", async () => {
    const received: unknown[] = [];
    const { host, sent } = setup({
      callTool: async (input) => {
        if (input.name === "delete_everything")
          throw new McpAppHostRefusal({ message: "Declined by the user." });
        received.push(input.arguments);
        return { content: [], structuredContent: { ok: true } };
      },
    });
    host.receive({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "refresh" } });
    host.receive({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "delete_everything", arguments: {} },
    });
    // postMessage's structured clone keeps undefined properties, which JSON cannot carry.
    host.receive({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "poll",
        arguments: { since: undefined, nested: { a: undefined, b: 1 }, list: [1, undefined] },
      },
    });
    await flush();
    expect(received).toStrictEqual([{}, { nested: { b: 1 }, list: [1, null] }]);
    expect(sent).toContainEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { content: [], structuredContent: { ok: true } },
    });
    expect(sent).toContainEqual({
      jsonrpc: "2.0",
      id: 8,
      error: { code: -32000, message: "Declined by the user." },
    });
  });

  it("rejects malformed requests and unsupported methods", () => {
    const { host, sent } = setup();
    host.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url: "javascript:x" },
    });
    host.receive({ jsonrpc: "2.0", id: 3, method: "sampling/createMessage", params: {} });
    host.receive({ jsonrpc: "2.0", id: 4, method: "ui/message", params: { role: "assistant" } });
    host.receive({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "poll", arguments: { since: 1n } },
    });
    expect(sent.map((message) => (message.error as { code: number }).code)).toEqual([
      -32602, -32601, -32602, -32602,
    ]);
  });

  it("refuses requests past the in-flight limit and posts nothing after dispose", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { host, sent } = setup({
      callTool: async () => {
        await gate;
        return { content: [] };
      },
    });
    for (let id = 0; id < 17; id++) {
      host.receive({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "slow" } });
    }
    expect(sent).toEqual([
      { jsonrpc: "2.0", id: 16, error: { code: -32000, message: "Too many requests in flight." } },
    ]);
    host.dispose();
    release();
    await flush();
    expect(sent).toHaveLength(1);
  });

  it("switches display mode only to one both sides offer, and tells the app", async () => {
    const { host, sent } = setup();
    initialize(host, { availableDisplayModes: ["inline", "fullscreen"] });
    sent.length = 0;
    host.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/request-display-mode",
      params: { mode: "pip" },
    });
    host.receive({
      jsonrpc: "2.0",
      id: 2,
      method: "ui/request-display-mode",
      params: { mode: "fullscreen" },
    });
    await flush();
    host.updateHostContext();
    expect(sent.find((m) => m.id === 1)?.result).toEqual({ mode: "inline" });
    expect(sent.find((m) => m.id === 2)?.result).toEqual({ mode: "fullscreen" });
    expect(sent.find((m) => m.method === "ui/notifications/host-context-changed")?.params).toEqual({
      displayMode: "fullscreen",
    });

    const declined = setup();
    initialize(declined.host, { availableDisplayModes: ["inline"] });
    declined.host.receive({
      jsonrpc: "2.0",
      id: 3,
      method: "ui/request-display-mode",
      params: { mode: "fullscreen" },
    });
    await flush();
    expect(declined.sent.find((m) => m.id === 3)?.result).toEqual({ mode: "inline" });
  });

  it("forwards model context and download requests, and declares both", async () => {
    const contexts: Array<unknown> = [];
    const downloads: Array<ReadonlyArray<{ readonly name: string }>> = [];
    const { host, sent } = setup({
      updateModelContext: async (update) => void contexts.push(update),
      downloadFile: async (files) => {
        downloads.push(files);
        if (files.length > 1) throw new McpAppHostRefusal({ message: "Declined by the user." });
      },
    });
    initialize(host);
    const capabilities = (
      sent[0]?.result as { hostCapabilities: Record<string, unknown> } | undefined
    )?.hostCapabilities;
    expect(capabilities?.updateModelContext).toEqual({ text: {}, structuredContent: {} });
    expect(capabilities?.downloadFile).toEqual({});

    host.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/update-model-context",
      params: {
        content: [{ type: "text", text: "2 overdue" }],
        structuredContent: { overdue: 2, since: undefined },
      },
    });
    const longName = `${"a".repeat(199)}😀.csv`;
    const embedded = {
      type: "resource",
      resource: { uri: "file:///report.csv", mimeType: "text/csv", text: "a,b" },
    };
    host.receive({
      jsonrpc: "2.0",
      id: 2,
      method: "ui/download-file",
      params: { contents: [embedded] },
    });
    host.receive({
      jsonrpc: "2.0",
      id: 3,
      method: "ui/download-file",
      params: {
        contents: [embedded, { type: "resource_link", uri: "ui://todos/export", name: longName }],
      },
    });
    host.receive({ jsonrpc: "2.0", id: 4, method: "ui/download-file", params: { contents: [{}] } });
    await flush();
    expect(contexts).toStrictEqual([
      { content: [{ type: "text", text: "2 overdue" }], structuredContent: { overdue: 2 } },
    ]);
    expect(downloads[0]).toEqual([
      {
        _tag: "embedded",
        name: "report.csv",
        mimeType: "text/csv",
        bytes: new TextEncoder().encode("a,b"),
      },
    ]);
    const capped = downloads[1]?.[1]?.name ?? "";
    expect(capped.length).toBeLessThanOrEqual(200);
    expect(capped.isWellFormed()).toBe(true);
    expect(sent.find((m) => m.id === 2)?.result).toEqual({});
    expect(sent.find((m) => m.id === 3)?.result).toEqual({ isError: true });
    expect(sent.find((m) => m.id === 4)?.error).toMatchObject({ code: -32602 });

    const unnamedUris = [
      "https://example.invalid/report.csv?version=2",
      "https://example.invalid/report.csv#page=2",
      "https://example.invalid/report.csv?next=/noise.json#page=3",
    ];
    for (const [index, uri] of unnamedUris.entries()) {
      const id = `download-${index}`;
      const downloadIndex = downloads.length;
      host.receive({
        jsonrpc: "2.0",
        id,
        method: "ui/download-file",
        params: { contents: [{ ...embedded, resource: { ...embedded.resource, uri } }] },
      });
      await flush();
      expect(downloads[downloadIndex]?.[0]).toMatchObject({ _tag: "embedded", name: "report.csv" });
      expect(sent.find((m) => m.id === id)?.result).toEqual({});
    }
  });
});
