// oxlint-disable effecttsgo/node-builtin-import -- The test creates temporary DevToolsActivePort files.
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { layer as registryLayer } from "./BrowserBackendRegistry.ts";
import * as ExternalChromiumBackend from "./ExternalChromiumBackend.ts";

interface SettingsOverrides {
  readonly defaultBrowserBackendId?: string | null;
  readonly externalChromiumCdpEndpoint?: string | null;
}

const settingsLayer = (overrides: SettingsOverrides = {}) =>
  Layer.mock(ServerSettings.ServerSettingsService, {
    getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, ...overrides }),
  });

const layerFor = (
  options: ExternalChromiumBackend.ExternalChromiumBackendOptions,
  overrides: SettingsOverrides = {},
) =>
  ExternalChromiumBackend.layerWithOptions(options).pipe(
    Layer.provideMerge(Layer.mergeAll(registryLayer, settingsLayer(overrides))),
  );

const program = <A, E>(
  effect: Effect.Effect<A, E, ExternalChromiumBackend.ExternalChromiumBackend>,
  options: ExternalChromiumBackend.ExternalChromiumBackendOptions,
  overrides: SettingsOverrides = {},
) => effect.pipe(Effect.scoped, Effect.provide(layerFor(options, overrides)));

const makeTempCandidate = async (content: string | null, id = "chrome") => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cdp-test-"));
  const path = NodePath.join(dir, "DevToolsActivePort");
  if (content !== null) await NodeFSP.writeFile(path, content);
  return {
    dir,
    candidate: { id, label: "Google Chrome", devToolsActivePortPaths: [path] },
  };
};

const withTempCandidate = <A, E, R>(
  content: string | null,
  use: (candidate: ExternalChromiumBackend.ChromiumBrowserCandidate) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const { dir, candidate } = yield* Effect.promise(() => makeTempCandidate(content));
    return yield* use(candidate).pipe(
      Effect.ensuring(Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }))),
    );
  });

const onlineProbe = async (): Promise<{ ok: boolean; label: string; wsEndpoint: string }> => ({
  ok: true,
  label: "Google Chrome",
  wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/abc",
});

describe("parseDevToolsActivePort", () => {
  it("reads the port and browser WebSocket path", () => {
    expect(
      ExternalChromiumBackend.parseDevToolsActivePort("9222\n/devtools/browser/abc-123\n"),
    ).toEqual({ port: 9222, path: "/devtools/browser/abc-123" });
  });

  it("rejects an out-of-range port or missing path", () => {
    expect(ExternalChromiumBackend.parseDevToolsActivePort("0\n/devtools/browser/abc")).toBeNull();
    expect(
      ExternalChromiumBackend.parseDevToolsActivePort("70000\n/devtools/browser/abc"),
    ).toBeNull();
    expect(ExternalChromiumBackend.parseDevToolsActivePort("9222\n/browser/abc")).toBeNull();
    expect(ExternalChromiumBackend.parseDevToolsActivePort("")).toBeNull();
  });
});

describe("external CDP endpoint validation", () => {
  it("accepts loopback http and ws endpoints", () => {
    expect(
      ExternalChromiumBackend.parseExternalCdpEndpoint("http://127.0.0.1:9222").wsEndpoint,
    ).toBeNull();
    expect(
      ExternalChromiumBackend.parseExternalCdpEndpoint("ws://127.0.0.1:9222/devtools/browser/abc")
        .wsEndpoint,
    ).toBe("ws://127.0.0.1:9222/devtools/browser/abc");
    expect(ExternalChromiumBackend.parseExternalCdpEndpoint("http://[::1]:9222").display).toBe(
      "http://[::1]:9222",
    );
  });

  it("rejects remote endpoints and non-CDP protocols", () => {
    expect(() =>
      ExternalChromiumBackend.parseExternalCdpEndpoint("http://192.168.1.5:9222"),
    ).toThrow(/loopback/);
    expect(() =>
      ExternalChromiumBackend.parseExternalCdpEndpoint("http://example.com:9222"),
    ).toThrow(/loopback/);
    expect(() => ExternalChromiumBackend.parseExternalCdpEndpoint("ftp://127.0.0.1:9222")).toThrow(
      /http, https, ws, or wss/,
    );
  });
});

describe("assertExternalCdpUrlAllowed", () => {
  it("allows http(s) pages and the initial blank tab", () => {
    expect(() =>
      ExternalChromiumBackend.assertExternalCdpUrlAllowed("https://example.com/page"),
    ).not.toThrow();
    expect(() =>
      ExternalChromiumBackend.assertExternalCdpUrlAllowed("http://localhost:3000"),
    ).not.toThrow();
    expect(() => ExternalChromiumBackend.assertExternalCdpUrlAllowed("about:blank")).not.toThrow();
  });

  it("rejects privileged browser and script URLs", () => {
    for (const url of [
      "chrome://settings",
      "chrome-extension://abc/page.html",
      "devtools://devtools/bundled/inspector.html",
      "edge://settings",
      "brave://settings",
      "vivaldi://settings",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,hi",
      "view-source:https://example.com",
    ]) {
      expect(() => ExternalChromiumBackend.assertExternalCdpUrlAllowed(url)).toThrow(/cannot open/);
    }
  });
});

describe("ExternalChromiumBackend", () => {
  it.effect("discovers a browser from DevToolsActivePort and exposes it", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) =>
      program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          yield* backend.refresh;
          const summaries = yield* backend.summaries;
          expect(summaries).toHaveLength(1);
          expect(summaries[0]).toMatchObject({
            id: "cdp:chrome",
            kind: "external-cdp",
            label: "Google Chrome",
            available: true,
            endpoint: "http://127.0.0.1:9222",
          });
          expect(summaries[0]?.profiles).toEqual([
            { id: "cdp:chrome/default", name: "Google Chrome" },
          ]);
        }),
        { candidates: [candidate], probe: onlineProbe },
      ),
    ),
  );

  it.effect("registers no backend when DevToolsActivePort is missing", () =>
    withTempCandidate(null, (candidate) =>
      program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          yield* backend.refresh;
          expect(yield* backend.summaries).toEqual([]);
        }),
        { candidates: [candidate], probe: onlineProbe },
      ),
    ),
  );

  it.effect("routes an explicit cdp profile to the discovered backend", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) =>
      program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          yield* backend.refresh;
          const target = yield* backend.resolveOpenTarget({
            profileId: "cdp:chrome/default",
            url: "https://example.com",
          });
          expect(target).toEqual({ backendId: "cdp:chrome" });
        }),
        { candidates: [candidate], probe: onlineProbe },
      ),
    ),
  );

  it.effect("fails loudly when an explicit cdp backend is offline", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) =>
      program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          yield* backend.refresh;
          const error = yield* backend
            .resolveOpenTarget({ profileId: "cdp:chrome/default", url: "https://example.com" })
            .pipe(Effect.flip);
          expect(error.tag).toBe("PreviewAutomationNoAvailableHostError");
          expect(error.message).toMatch(/offline|remote debugging/);
        }),
        {
          candidates: [candidate],
          probe: async () => ({ ok: false, error: "Google Chrome is offline." }),
        },
      ),
    ),
  );

  it.effect("discovers an explicit cdp backend without a prior refresh", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) =>
      program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          const target = yield* backend.resolveOpenTarget({
            profileId: "cdp:chrome/default",
            url: "https://example.com",
          });
          expect(target).toEqual({ backendId: "cdp:chrome" });
        }),
        { candidates: [candidate], probe: onlineProbe },
      ),
    ),
  );

  it.effect("discovers the saved default cdp backend without a prior refresh", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) =>
      program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          expect(yield* backend.resolveOpenTarget({ url: "https://example.com" })).toEqual({
            backendId: "cdp:chrome",
          });
        }),
        { candidates: [candidate], probe: onlineProbe },
        { defaultBrowserBackendId: "cdp:chrome" },
      ),
    ),
  );

  it.effect("uses a configured default cdp backend only for public http(s) pages", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) =>
      program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          yield* backend.refresh;
          expect(yield* backend.resolveOpenTarget({ url: "https://example.com" })).toEqual({
            backendId: "cdp:chrome",
          });
          expect(yield* backend.resolveOpenTarget({ url: "http://localhost:3000" })).toBeNull();
        }),
        { candidates: [candidate], probe: onlineProbe },
        { defaultBrowserBackendId: "cdp:chrome" },
      ),
    ),
  );

  it.effect("creates background tabs, emulates focus, and disconnects after the last tab", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) => {
      const pages: Array<{ url: () => string; close: ReturnType<typeof vi.fn> }> = [];
      const context = {
        pages: () => pages,
        newCDPSession: async () => pageCdp,
        newPage: async () => {
          const page = makeFakePage();
          pages.push(page);
          return page;
        },
      };
      const browserCdp = {
        send: vi.fn(async (method: string, _params: unknown) => {
          if (method === "Target.createTarget") {
            pages.push(makeFakePage());
            return { targetId: "target-1" };
          }
          return {};
        }),
        detach: vi.fn(async () => {}),
      };
      const pageCdp = { send: vi.fn(async () => ({})) };
      const browser = {
        contexts: () => [context],
        newBrowserCDPSession: async () => browserCdp,
        newContext: async () => context,
        close: vi.fn(async () => {}),
      };
      const connectOverCDP = vi.fn(async () => browser as never);
      function makeFakePage() {
        return { url: () => "about:blank", close: vi.fn(async () => {}) };
      }

      return program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          yield* backend.refresh;
          const first = yield* backend.openBackgroundPage("cdp:chrome");
          const second = yield* backend.openBackgroundPage("cdp:chrome");

          expect(connectOverCDP).toHaveBeenCalledTimes(1);
          expect(browserCdp.send).toHaveBeenCalledWith("Target.createTarget", {
            url: "about:blank",
            background: true,
          });
          expect(browserCdp.send).toHaveBeenCalledTimes(2);
          expect(pageCdp.send).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", {
            enabled: true,
          });

          yield* Effect.promise(() => first.close());
          expect(pages[0]?.close).toHaveBeenCalledTimes(1);
          expect(browser.close).not.toHaveBeenCalled();

          yield* Effect.promise(() => second.close());
          expect(pages[1]?.close).toHaveBeenCalledTimes(1);
          expect(browser.close).toHaveBeenCalledTimes(1);
        }),
        { candidates: [candidate], probe: onlineProbe, connectOverCDP },
      );
    }),
  );

  it.effect("serializes concurrent background tab creation without colliding pages", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) => {
      const pages: Array<{ url: () => string; close: ReturnType<typeof vi.fn> }> = [];
      let activeTargets = 0;
      let maxActiveTargets = 0;
      const pageCdp = { send: vi.fn(async () => ({})) };
      const context = {
        pages: () => pages,
        newCDPSession: async () => pageCdp,
        newPage: async () => {
          const page = { url: () => "about:blank", close: vi.fn(async () => {}) };
          pages.push(page);
          return page;
        },
      };
      const browserCdp = {
        send: vi.fn(async (method: string, _params: unknown) => {
          if (method === "Target.createTarget") {
            activeTargets += 1;
            maxActiveTargets = Math.max(maxActiveTargets, activeTargets);
            await Promise.resolve();
            const page = { url: () => "about:blank", close: vi.fn(async () => {}) };
            pages.push(page);
            activeTargets -= 1;
            return { targetId: `target-${pages.length}` };
          }
          return {};
        }),
        detach: vi.fn(async () => {}),
      };
      const browser = {
        contexts: () => [context],
        newBrowserCDPSession: async () => browserCdp,
        newContext: async () => context,
        close: vi.fn(async () => {}),
      };
      const connectOverCDP = vi.fn(async () => browser as never);

      return program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          yield* backend.refresh;
          const [first, second] = yield* Effect.all(
            [backend.openBackgroundPage("cdp:chrome"), backend.openBackgroundPage("cdp:chrome")],
            { concurrency: "unbounded" },
          );
          expect(maxActiveTargets).toBe(1);
          expect(first.page).not.toBe(second.page);
          expect(pages).toHaveLength(2);

          yield* Effect.promise(() => first.close());
          yield* Effect.promise(() => second.close());
          expect(pages[0]?.close).toHaveBeenCalledTimes(1);
          expect(pages[1]?.close).toHaveBeenCalledTimes(1);
        }),
        { candidates: [candidate], probe: onlineProbe, connectOverCDP },
      );
    }),
  );

  it.effect("rejects redirects while probing the CDP endpoint", () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("redirect blocked");
    });
    vi.stubGlobal("fetch", fetchMock);
    return program(
      Effect.gen(function* () {
        const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
        const result = yield* backend.probeEndpoint("http://127.0.0.1:9222");
        expect(result.ok).toBe(false);
        expect(fetchMock).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ redirect: "error" }),
        );
      }),
      { candidates: [] },
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));
  });

  it.effect("reconnects after the external browser disconnects", () =>
    withTempCandidate("9222\n/devtools/browser/abc\n", (candidate) => {
      const pages: Array<{ url: () => string; close: ReturnType<typeof vi.fn> }> = [];
      const pageCdp = { send: vi.fn(async () => ({})) };
      function makeFakePage() {
        return { url: () => "about:blank", close: vi.fn(async () => {}) };
      }
      const context = {
        pages: () => pages,
        newCDPSession: async () => pageCdp,
        newPage: async () => {
          const page = makeFakePage();
          pages.push(page);
          return page;
        },
      };
      const connections: Array<{ readonly fireDisconnect: () => void }> = [];
      const connectOverCDP = vi.fn(async () => {
        let connected = true;
        let onDisconnect: (() => void) | undefined;
        const browserCdp = {
          send: vi.fn(async (method: string) => {
            if (method === "Target.createTarget") {
              pages.push(makeFakePage());
              return { targetId: "target-1" };
            }
            return {};
          }),
          detach: vi.fn(async () => {}),
        };
        const browser = {
          isConnected: () => connected,
          once: (event: string, handler: () => void) => {
            if (event === "disconnected") onDisconnect = handler;
          },
          contexts: () => [context],
          newBrowserCDPSession: async () => browserCdp,
          newContext: async () => context,
          close: vi.fn(async () => {}),
        };
        connections.push({
          fireDisconnect: () => {
            connected = false;
            onDisconnect?.();
          },
        });
        return browser as never;
      });

      return program(
        Effect.gen(function* () {
          const backend = yield* ExternalChromiumBackend.ExternalChromiumBackend;
          yield* backend.refresh;
          const first = yield* backend.openBackgroundPage("cdp:chrome");
          expect(connectOverCDP).toHaveBeenCalledTimes(1);

          // The user quit or restarted Chrome; the cached connection can never open a tab again.
          connections[0]!.fireDisconnect();
          const second = yield* backend.openBackgroundPage("cdp:chrome");
          expect(connectOverCDP).toHaveBeenCalledTimes(2);

          yield* Effect.promise(() => first.close());
          yield* Effect.promise(() => second.close());
        }),
        { candidates: [candidate], probe: onlineProbe, connectOverCDP },
      );
    }),
  );
});
