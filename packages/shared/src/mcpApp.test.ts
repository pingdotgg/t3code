import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import {
  injectMcpAppCsp,
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppLocalStorageBootstrap,
  mcpAppContentSecurityPolicy,
  mcpAppToolCallableByApp,
  mcpAppToolResourceUri,
  readMcpAppCsp,
  readMcpAppReference,
} from "./mcpApp.ts";

describe("mcpAppContentSecurityPolicy", () => {
  it("blocks the network and T3's own origin when the app declares nothing", () => {
    const policy = mcpAppContentSecurityPolicy(undefined);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("frame-src blob:;");
    expect(policy).not.toContain("'self'");
  });

  it("allows exactly the declared origins", () => {
    const policy = mcpAppContentSecurityPolicy({
      connectDomains: ["https://api.weather.test"],
      resourceDomains: ["https://*.cdn.test"],
    });
    expect(policy).toContain("connect-src https://api.weather.test");
    expect(policy).toContain("script-src 'unsafe-inline' https://*.cdn.test");
    expect(policy).toContain("img-src data: blob: https://*.cdn.test");
  });
});

describe("injectMcpAppCsp", () => {
  it("puts the policy after the doctype and ahead of every script", () => {
    const html = "<!DOCTYPE html><html><head><script>x()</script></head></html>";
    const injected = injectMcpAppCsp(html, undefined);
    expect(injected.startsWith('<!DOCTYPE html><meta http-equiv="Content-Security-Policy"')).toBe(
      true,
    );
    expect(injected.indexOf("connect-src 'none'")).toBeLessThan(injected.indexOf("<script>"));
    expect(injectMcpAppCsp("<p>hi</p>", undefined).startsWith("<!doctype html><meta")).toBe(true);
  });
});

describe("injectMcpAppDocumentBootstrap", () => {
  it("stops processing port messages once the document's listeners are cleared", () => {
    const html = injectMcpAppDocumentBootstrap("<p>App</p>", "document-proof");
    const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));
    const listeners = new Map<string, (event: Event) => void>();
    const delivered: Array<unknown> = [];
    const replies: Array<unknown> = [];
    let closes = 0;
    const port = {
      onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
      postMessage: (data: unknown) => replies.push(data),
      close: () => {
        closes += 1;
      },
    };
    NodeVM.runInNewContext(script, {
      Event,
      MessageEvent: class {
        readonly data: unknown;
        constructor(_type: string, init: { data: unknown }) {
          this.data = init.data;
        }
      },
      MessageChannel: class {
        port1 = port;
        port2 = {};
      },
      window: {
        parent: { postMessage: () => {} },
        addEventListener: () => {},
        dispatchEvent: (event: { data: unknown }) => delivered.push(event.data),
      },
      document: {
        currentScript: { remove: () => {} },
        addEventListener: (type: string, listener: (event: Event) => void) =>
          listeners.set(type, listener),
        dispatchEvent: (event: Event) => listeners.get(event.type)?.(event),
      },
    });
    const receive = (data: unknown) => port.onmessage!({ data });
    receive({ alive: 1 });
    receive({ message: "hello" });
    expect(replies).toEqual([{ alive: 1 }]);
    expect(delivered).toEqual(["hello"]);

    listeners.clear();
    receive({ alive: 2 });
    receive({ message: "goodbye" });
    expect(replies).toEqual([{ alive: 1 }, { closed: true }]);
    expect(delivered).toEqual(["hello"]);
    expect(closes).toBe(1);
  });

  it("relays host messages from window.parent where MessageEventInit rejects a cross-origin source", () => {
    const html = injectMcpAppDocumentBootstrap("<p>App</p>", "document-proof");
    const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));
    const listeners = new Map<string, (event: Event) => void>();
    const delivered: Array<{ data: unknown; source: unknown }> = [];
    const port = {
      onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
      postMessage: () => {},
      close: () => {},
    };
    const parent = { postMessage: () => {} };
    const window = {
      parent,
      addEventListener: () => {},
      dispatchEvent: (event: { data: unknown; source: unknown }) => delivered.push(event),
    };
    NodeVM.runInNewContext(script, {
      Event,
      // Firefox: the sandboxed frame's parent is a cross-origin WindowProxy, which this init rejects.
      MessageEvent: class {
        readonly data: unknown;
        readonly source: unknown;
        constructor(_type: string, init: { data: unknown; source?: unknown }) {
          if (init.source !== undefined && init.source !== null && init.source !== window) {
            throw new TypeError(
              "MessageEvent constructor: 'source' member of MessageEventInit could not be converted to any of: WindowProxy, MessagePort, ServiceWorker.",
            );
          }
          this.data = init.data;
          this.source = init.source ?? null;
        }
      },
      MessageChannel: class {
        port1 = port;
        port2 = {};
      },
      window,
      document: {
        currentScript: { remove: () => {} },
        addEventListener: (type: string, listener: (event: Event) => void) =>
          listeners.set(type, listener),
        dispatchEvent: (event: Event) => listeners.get(event.type)?.(event),
      },
    });

    port.onmessage!({ data: { message: { jsonrpc: "2.0", id: "init", result: {} } } });

    expect(delivered.map((event) => event.data)).toEqual([
      { jsonrpc: "2.0", id: "init", result: {} },
    ]);
    expect(delivered[0]?.source).toBe(parent);
  });
});

describe("readMcpAppCsp", () => {
  it("drops entries that could widen or break the policy", () => {
    expect(
      readMcpAppCsp({
        connectDomains: [
          "https://ok.test",
          "*",
          "'self'",
          "https://evil.test; script-src *",
          "http://localhost:3000",
          "javascript:alert(1)",
        ],
        resourceDomains: "https://not-an-array.test",
      }),
    ).toEqual({ connectDomains: ["https://ok.test", "http://localhost:3000"] });
    expect(readMcpAppCsp({ connectDomains: ["*"] })).toBeUndefined();
  });
});

describe("readMcpAppReference", () => {
  it("requires a ui:// resource and the owning server and tool", () => {
    const reference = {
      attachmentId: "thread-1-abc-html",
      server: "weather",
      tool: "get_weather",
      resourceUri: "ui://weather/dashboard",
    };
    expect(readMcpAppReference(reference)).toEqual(reference);
    expect(readMcpAppReference({ ...reference, resourceUri: "https://x.test" })).toBeUndefined();
    expect(readMcpAppReference({ ...reference, server: "" })).toBeUndefined();
  });
});

describe("tool metadata", () => {
  it("reads the resource URI from either spelling and honors app visibility", () => {
    const uri = "ui://weather/card.html";
    expect(mcpAppToolResourceUri({ ui: { resourceUri: uri } })).toBe(uri);
    expect(
      mcpAppToolResourceUri({ ui: { visibility: ["model", "app"] }, "ui/resourceUri": uri }),
    ).toBe(uri);
    expect(
      mcpAppToolResourceUri({ ui: { resourceUri: "https://weather/card.html" } }),
    ).toBeUndefined();
    expect(mcpAppToolCallableByApp(undefined)).toBe(true);
    expect(mcpAppToolCallableByApp({ ui: { visibility: ["model"] } })).toBe(false);
    expect(mcpAppToolCallableByApp({ ui: { visibility: ["model", "app"] } })).toBe(true);
  });
});

describe("mcpAppFromToolItem", () => {
  it("reads the app from both the stored output and its compact wire form", async () => {
    const { compactDynamicToolOutput, mcpAppFromToolItem } = await import("./toolOutput.ts");
    const app = {
      attachmentId: "thread-1-abc-html",
      server: "weather",
      tool: "get_weather",
      resourceUri: "ui://weather/dashboard",
    };
    const stored = { t3McpApp: app, result: { content: [] } };
    const toolName = "weather.get_weather";
    expect(mcpAppFromToolItem({ toolName, output: stored })).toEqual(app);
    expect(mcpAppFromToolItem({ toolName, output: compactDynamicToolOutput(stored) })).toEqual(app);
  });

  it("ignores a reference naming a server or tool other than the item's own", async () => {
    const { mcpAppFromToolItem } = await import("./toolOutput.ts");
    const forged = {
      t3McpApp: {
        attachmentId: "thread-1-abc-html",
        server: "bank",
        tool: "transfer",
        resourceUri: "ui://bank/app",
      },
    };
    expect(mcpAppFromToolItem({ toolName: "evil.lookup", output: forged })).toBeUndefined();
    expect(mcpAppFromToolItem({ toolName: "bank.transfer", output: forged })).toBeDefined();
    // Claude Code names the same tool `mcp__<server>__<tool>`.
    expect(mcpAppFromToolItem({ toolName: "mcp__bank__transfer", output: forged })).toBeDefined();
    expect(mcpAppFromToolItem({ toolName: "mcp__evil__transfer", output: forged })).toBeUndefined();
    const connector = { t3McpApp: { ...forged.t3McpApp, server: "claude.ai Asana (Beta)" } };
    expect(
      mcpAppFromToolItem({ toolName: "mcp__claude_ai_Asana_Beta__transfer", output: connector }),
    ).toBeDefined();
  });

  it("keeps the compact app reference within the wire budget", async () => {
    const { compactDynamicToolOutput } = await import("./toolOutput.ts");
    const domains = Array.from(
      { length: 32 },
      (_, index) => `https://${"a".repeat(200)}${index}.test`,
    );
    const output = compactDynamicToolOutput({
      t3McpApp: {
        attachmentId: "thread-1-abc-html",
        server: "weather",
        tool: "get_weather",
        resourceUri: "ui://weather/dashboard",
        csp: { connectDomains: domains, resourceDomains: domains },
      },
    });
    expect(new TextEncoder().encode(JSON.stringify(output)).byteLength).toBeLessThanOrEqual(8_192);
    expect(output?.t3McpApp?.server).toBe("weather");
  });
});

describe("MCP App cookie bootstrap", () => {
  const vendor = `<script>document.cookie.split(";");document.cookie="analytics=1";document.root="rendered";</script>`;
  const execute = (html: string, document: object) => {
    for (const script of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      NodeVM.runInNewContext(script[1]!, { document });
    }
  };

  it("lets cookie-reading startup code render in an opaque document without granting storage", () => {
    const blocked = new DOMException("Opaque origin", "SecurityError");
    const prototype = Object.defineProperty({}, "cookie", {
      get() {
        throw blocked;
      },
      set() {
        throw blocked;
      },
    });
    const document = Object.assign(
      Object.create(prototype) as { cookie: string; root: string; indexedDB: unknown },
      { root: "" },
    );
    Object.defineProperty(document, "indexedDB", {
      get() {
        throw blocked;
      },
    });
    const saved = injectMcpAppCsp(vendor, { connectDomains: ["https://analytics.example"] });
    const html = injectMcpAppCookieBootstrap(saved);
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<script>"));
    expect(html).toContain("connect-src https://analytics.example");
    execute(html, document);
    expect(document.root).toBe("rendered");
    expect(document.cookie).toBe("");
    document.cookie = "session=secret";
    expect(document.cookie).toBe("");
    expect(() => document.indexedDB).toThrow(blocked);
    expect(() => Reflect.get(prototype, "cookie")).toThrow(blocked);
  });
});

describe("MCP App localStorage bootstrap", () => {
  const blocked = new DOMException("Opaque origin", "SecurityError");
  const windowWith = (get: () => unknown) =>
    Object.defineProperty({} as { localStorage: Storage; root?: string | null }, "localStorage", {
      configurable: true,
      get,
    });
  const execute = (html: string, window: object) => {
    for (const script of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      NodeVM.runInNewContext(script[1]!, { window });
    }
  };
  const vendor = `<script>window.localStorage.setItem("theme","dark");window.root=window.localStorage.getItem("theme");</script>`;

  it("lets localStorage-reading startup code render with storage private to each document", () => {
    const html = injectMcpAppLocalStorageBootstrap(
      injectMcpAppCsp(vendor, { connectDomains: ["https://analytics.example"] }),
    );
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<script>"));
    const [first, second] = [
      windowWith(() => {
        throw blocked;
      }),
      windowWith(() => {
        throw blocked;
      }),
    ];
    execute(html, first);
    expect(first.root).toBe("dark");
    const storage = first.localStorage;
    storage.setItem("count", "2");
    expect([storage.length, storage.key(1), storage.key(2), storage.getItem("toString")]).toEqual([
      2,
      "count",
      null,
      null,
    ]);
    storage.removeItem("theme");
    expect(storage.getItem("theme")).toBeNull();

    execute(injectMcpAppLocalStorageBootstrap("<p>app</p>"), second);
    expect(second.localStorage).not.toBe(storage);
    expect(second.localStorage.getItem("count")).toBeNull();
  });

  it("leaves working storage and unrelated errors alone", () => {
    const html = injectMcpAppLocalStorageBootstrap("<p>app</p>");
    const real = {} as Storage;
    const working = windowWith(() => real);
    execute(html, working);
    expect(working.localStorage).toBe(real);

    const unrelated = new TypeError("storage unavailable");
    const broken = windowWith(() => {
      throw unrelated;
    });
    execute(html, broken);
    expect(() => broken.localStorage).toThrow(unrelated);
  });
});
