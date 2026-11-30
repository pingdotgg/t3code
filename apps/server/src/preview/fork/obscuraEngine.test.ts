// @effect-diagnostics nodeBuiltinImport:off -- Fakes a child process for the Promise-based engine.
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { Browser, BrowserContext } from "playwright-core";

import { ServerSettingsService } from "../../serverSettings.ts";

import * as NodeVM from "node:vm";

import {
  createObscuraWire,
  makeObscuraContextHook,
  ObscuraEngine,
  obscuraCdpFallback,
  obscuraCommand,
  obscuraNetError,
  readSettled,
  resolveObscuraBinary,
  settleInBackground,
  stillPending,
} from "./obscuraEngine.ts";

class FakeChild extends NodeEvents.EventEmitter {
  readonly stderr = new NodeEvents.EventEmitter();
  exitCode: number | null = null;
  signalCode: string | null = null;
  stopped = false;
  // The watchdog shell stops Obscura and exits when its stdin closes.
  readonly stdin = Object.assign(new NodeEvents.EventEmitter(), {
    end: () => {
      if (this.stopped) return;
      this.stopped = true;
      this.exitCode = 0;
      this.emit("exit", 0, null);
    },
  });
}

class FakeBrowser extends NodeEvents.EventEmitter {
  readonly open = new Set<NodeEvents.EventEmitter>();
  closed = false;
  contexts() {
    return [...this.open];
  }
  async newContext() {
    const context = Object.assign(new NodeEvents.EventEmitter(), {
      newCDPSession: async () => ({ send: async () => ({}) }),
    });
    this.open.add(context);
    context.once("close", () => this.open.delete(context));
    return context as unknown as BrowserContext;
  }
  async close() {
    this.closed = true;
  }
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })));
});

const setup = async (behavior: "ready" | "missing" = "ready") => {
  const runDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "obscura-engine-"));
  dirs.push(runDir);
  const children: FakeChild[] = [];
  const spawned: Array<{ binary: string; args: readonly string[] }> = [];
  const endpoints: string[] = [];
  const browsers: FakeBrowser[] = [];
  const engine = new ObscuraEngine({
    runDir,
    platform: "darwin",
    idleMs: 0,
    spawn: ((binary: string, args: readonly string[]) => {
      const child = new FakeChild();
      children.push(child);
      spawned.push({ binary, args });
      const readyFile = args[args.indexOf("--ready-file") + 1]!;
      if (behavior === "missing") {
        queueMicrotask(() =>
          child.emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" })),
        );
      } else {
        void NodeFSP.writeFile(readyFile, JSON.stringify({ port: 4321 + children.length }));
      }
      return child;
    }) as never,
    connect: async (endpoint) => {
      endpoints.push(endpoint);
      const browser = new FakeBrowser();
      browsers.push(browser);
      return browser as unknown as Browser;
    },
  });
  return { engine, children, spawned, endpoints, browsers };
};

describe("ObscuraEngine", () => {
  it("starts one loopback server and connects to the port it publishes", async () => {
    const { engine, spawned, endpoints } = await setup();
    await engine.newContext("/bin/obscura");
    await engine.newContext("/bin/obscura");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.binary).toBe("/bin/sh");
    expect(spawned[0]!.args.slice(2, 3)).toEqual(["/bin/obscura"]);
    expect(spawned[0]!.args).toEqual(
      expect.arrayContaining(["serve", "--host", "127.0.0.1", "--allow-private-network"]),
    );
    expect(endpoints).toEqual(["ws://127.0.0.1:4322/devtools/browser"]);
    await engine.close();
  });

  it("names the configured path when the binary is missing", async () => {
    const { engine } = await setup("missing");
    await expect(engine.newContext("/nope/obscura")).rejects.toThrow(
      "Obscura was not found at /nope/obscura",
    );
  });

  it("starts a fresh server after the old one disconnects", async () => {
    const { engine, spawned, browsers, children } = await setup();
    await engine.newContext("/bin/obscura");
    browsers[0]!.emit("disconnected");
    expect(children[0]!.stopped).toBe(true);
    await engine.newContext("/bin/obscura");
    expect(spawned).toHaveLength(2);
    await engine.close();
  });

  it("stops the server once its last context closes", async () => {
    const { engine, browsers, children } = await setup();
    const context = await engine.newContext("/bin/obscura");
    const killed = new Promise((resolve) => children[0]!.once("exit", resolve));
    (context as unknown as NodeEvents.EventEmitter).emit("close");
    await killed;
    expect(browsers[0]!.closed).toBe(true);
    expect(children[0]!.stopped).toBe(true);
  });

  it("defaults to the installer path and expands a leading tilde", () => {
    expect(resolveObscuraBinary({ enabled: true, binaryPath: "" }, "/home/me")).toBe(
      "/home/me/.local/bin/obscura",
    );
    expect(resolveObscuraBinary({ enabled: true, binaryPath: "~/bin/obscura" }, "/home/me")).toBe(
      "/home/me/bin/obscura",
    );
  });

  it("retries an isolated-world script for new documents only", () => {
    const error = new Error("Immediate scripts in isolated worlds are not supported");
    const params = { source: "x", worldName: "w", runImmediately: true };
    expect(obscuraCdpFallback("Page.addScriptToEvaluateOnNewDocument", params, error)).toEqual({
      ...params,
      runImmediately: false,
    });
    expect(obscuraCdpFallback("Page.navigate", params, error)).toBeUndefined();
    expect(
      obscuraCdpFallback("Page.addScriptToEvaluateOnNewDocument", params, new Error("other")),
    ).toBeUndefined();
  });

  it("settles a promise in the page and reads its outcome back without awaiting it", async () => {
    const announced: string[] = [];
    const bothAnnounced = Promise.withResolvers<void>();
    const page = NodeVM.createContext({
      __t3ObscuraSettled: (id: string) => {
        if (announced.push(id) === 2) bothAnnounced.resolve();
      },
    });
    const run = (expression: string) => NodeVM.runInContext(expression, page) as unknown;
    expect(run(settleInBackground("a", "Promise.resolve(41 + 1) // trailing comment"))).toBe(true);
    expect(run(settleInBackground("b", "Promise.reject(new Error('gone'))"))).toBe(true);
    await bothAnnounced.promise;
    expect(announced.sort()).toEqual(["a", "b"]);
    expect(run(readSettled("a"))).toBe(42);
    expect(() => run(readSettled("b"))).toThrow("gone");
    expect(() => run(readSettled("a"))).toThrow("Execution context was destroyed.");
    expect(run(settleInBackground("c", "new Promise(() => {})"))).toBe(true);
    expect(run(stillPending("c"))).toBe(true);
    expect(NodeVM.runInContext(stillPending("c"), NodeVM.createContext({}))).toBe(false);
  });

  it.effect("keeps desktop tabs on the server only while Obscura can run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "obscura-hook-")),
        );
        dirs.push(dir);
        const binary = NodePath.join(dir, "obscura");
        yield* Effect.promise(() => NodeFSP.writeFile(binary, ""));
        const withObscura = (enabled: boolean, binaryPath = binary): ServerSettings => ({
          ...DEFAULT_SERVER_SETTINGS,
          obscuraBrowser: { enabled, binaryPath },
        });
        const changes = yield* Queue.unbounded<ServerSettings>();
        const pulled = yield* Queue.unbounded<void>();
        const settings = {
          getSettings: Effect.succeed(withObscura(true)),
          subscribeChanges: Effect.succeed(
            Stream.fromQueue(changes).pipe(Stream.tap(() => Queue.offer(pulled, undefined))),
          ),
        } as unknown as ServerSettingsService["Service"];
        const desktop = { available: true };
        const forkContext = yield* makeObscuraContextHook(dir, desktop).pipe(
          Effect.provideService(ServerSettingsService, settings),
        );
        // Changes apply in order, so once a repeat of a change is pulled the change itself applied.
        const change = (next: ServerSettings) =>
          Effect.gen(function* () {
            yield* Queue.offerAll(changes, [next, next]);
            yield* Queue.take(pulled);
            yield* Queue.take(pulled);
          });

        expect(desktop.available).toBe(false);

        yield* change(withObscura(false));
        expect(desktop.available).toBe(true);
        expect(yield* Effect.promise(() => forkContext())).toBeUndefined();

        const later = NodePath.join(dir, "installed-later");
        yield* change(withObscura(true, later));
        expect(desktop.available).toBe(true);
        yield* Effect.promise(() => NodeFSP.writeFile(later, ""));
        expect(desktop.available).toBe(false);
      }),
    ),
  );

  it("runs Obscura under a watchdog shell except on Windows", () => {
    expect(obscuraCommand("/opt/obscura", ["serve"], "darwin")).toEqual([
      "/bin/sh",
      ["-c", expect.stringContaining('wait "$child"'), "/opt/obscura", "serve"],
    ]);
    expect(obscuraCommand("C:\\obscura.exe", ["serve"], "win32")).toEqual([
      "C:\\obscura.exe",
      ["serve"],
    ]);
  });

  it("reports a failed navigation the way Chromium does", () => {
    const wire = createObscuraWire();
    const navigate = {
      id: 7,
      sessionId: "s1",
      method: "Page.navigate",
      params: { url: "http://127.0.0.1:1/", frameId: "page-1" },
    };
    expect(wire.outgoing(navigate)).toBeUndefined();
    const failed = wire.incoming({
      id: 7,
      sessionId: "s1",
      error: { message: "Network error: http://127.0.0.1:1/: error sending request for url" },
    });
    expect(failed.map((message) => message.method ?? "response")).toEqual([
      "Network.requestWillBeSent",
      "Network.loadingFailed",
      "response",
    ]);
    expect(failed[1]!.params).toMatchObject({ errorText: "net::ERR_CONNECTION_REFUSED" });
    expect(failed[2]).toMatchObject({
      id: 7,
      sessionId: "s1",
      result: { frameId: "page-1", errorText: "net::ERR_CONNECTION_REFUSED" },
    });
    const [committed] = wire.incoming({
      sessionId: "s1",
      method: "Page.frameNavigated",
      params: { frame: { id: "page-1", url: "http://127.0.0.1:1/" } },
    });
    expect(committed!.params).toMatchObject({
      frame: { url: "chrome-error://chromewebdata/", unreachableUrl: "http://127.0.0.1:1/" },
    });
    const later = {
      sessionId: "s1",
      method: "Page.frameNavigated",
      params: { frame: { url: "http://127.0.0.1:1/" } },
    };
    expect(wire.incoming(later)).toEqual([later]);
  });

  it("passes successful navigations and other errors through untouched", () => {
    const wire = createObscuraWire();
    wire.outgoing({ id: 1, method: "Page.navigate", params: { url: "https://example.com" } });
    const ok = { id: 1, result: { frameId: "page-1", loaderId: "l1" } };
    expect(wire.incoming(ok)).toEqual([ok]);
    wire.outgoing({ id: 2, method: "Page.navigate", params: { url: "https://example.com" } });
    const other = { id: 2, error: { message: "Invalid params" } };
    expect(wire.incoming(other)).toEqual([other]);
  });

  it("settles Stop locally, since Obscura has no Page.stopLoading", () => {
    const wire = createObscuraWire();
    expect(wire.outgoing({ id: 3, sessionId: "s2", method: "Page.stopLoading" })).toEqual({
      id: 3,
      sessionId: "s2",
      result: {},
    });
    expect(wire.outgoing({ id: 4, method: "Page.reload" })).toBeUndefined();
  });

  it("names Obscura fetch failures with Chromium's net errors", () => {
    expect(obscuraNetError("dns error: failed to lookup address")).toBe(
      "net::ERR_NAME_NOT_RESOLVED",
    );
    expect(obscuraNetError("operation timed out")).toBe("net::ERR_TIMED_OUT");
    expect(obscuraNetError("invalid peer certificate")).toBe("net::ERR_CERT_AUTHORITY_INVALID");
    expect(obscuraNetError("something else")).toBe("net::ERR_FAILED");
  });
});
