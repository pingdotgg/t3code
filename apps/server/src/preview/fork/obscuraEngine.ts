// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Owns the Obscura process and Playwright connection outside the Effect runtime, like ServerBrowserContexts.
import type { ObscuraBrowserSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { constVoid } from "effect/Function";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, CDPSession, Frame, Page } from "playwright-core";

import * as HostProcess from "@t3tools/shared/HostProcess";

import { ServerSettingsService } from "../../serverSettings.ts";

// Fork: runs the server browser on Obscura (https://github.com/h4ckf0r0day/obscura) when enabled.
// Every CDP connection to `obscura serve` is its own browser, so the panel stream and the agent's
// preview tools must share this one Playwright connection; ServerBrowser already works that way.

const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const READY_TIMEOUT_MS = 15_000;
const READY_POLL_MS = 50;
const IDLE_MS = 5 * 60_000;

export type ContextOptions = Parameters<Browser["newContext"]>[0];

export const resolveObscuraBinary = (settings: ObscuraBrowserSettings, home = NodeOS.homedir()) =>
  settings.binaryPath === ""
    ? NodePath.join(home, ".local", "bin", "obscura")
    : settings.binaryPath.replace(/^~(?=$|\/)/, home);

const obscuraServeArgs = (readyFile: string) => [
  "serve",
  "--port",
  "0",
  "--host",
  "127.0.0.1",
  // Previews are mostly local dev servers, which Obscura blocks by default.
  "--allow-private-network",
  "--quiet",
  "--ready-file",
  readyFile,
];

/**
 * Runs Obscura under a shell that stops it once our stdin pipe closes, so a server killed without
 * cleanup (SIGKILL, crash) leaves no browser behind. The shell exits with Obscura's own status.
 */
// A background job's stdin is /dev/null in a non-interactive shell, so the pipe moves to fd 3 first.
const WATCHDOG =
  'exec 3<&0; "$0" "$@" </dev/null & child=$!; (cat <&3 >/dev/null; kill "$child" 2>/dev/null) & wait "$child"';

export const obscuraCommand = (
  binary: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): readonly [string, ReadonlyArray<string>] =>
  platform === "win32" ? [binary, args] : ["/bin/sh", ["-c", WATCHDOG, binary, ...args]];

interface Instance {
  readonly binary: string;
  readonly browser: Promise<Browser>;
  readonly stop: () => Promise<void>;
}

interface Options {
  readonly runDir: string;
  readonly platform: NodeJS.Platform;
  readonly spawn?: typeof NodeChildProcess.spawn;
  readonly connect?: (endpoint: string) => Promise<Browser>;
  readonly idleMs?: number;
}

export class ObscuraEngine {
  private readonly options: Options;
  private instance: Instance | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(options: Options) {
    this.options = options;
  }

  async newContext(binary: string, contextOptions?: ContextOptions): Promise<BrowserContext> {
    if (this.closed) throw new Error("The Obscura browser is closed.");
    clearTimeout(this.idleTimer);
    if (this.instance && this.instance.binary !== binary) void this.retire(this.instance, true);
    this.instance ??= this.start(binary);
    const instance = this.instance;
    const context = await (await instance.browser).newContext(contextOptions);
    context.on("close", () => this.retireWhenIdle(instance));
    adaptCdpSessions(context);
    return context;
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    const instance = this.instance;
    this.instance = undefined;
    await instance?.stop();
  }

  private start(binary: string): Instance {
    const readyFile = NodePath.join(this.options.runDir, `obscura-${NodeCrypto.randomUUID()}.json`);
    const spawn = this.options.spawn ?? NodeChildProcess.spawn;
    let child: NodeChildProcess.ChildProcess | undefined;
    let stderr = "";
    let exited: string | undefined;
    // Ending the watchdog's stdin stops Obscura; a server that dies, even by SIGKILL, ends it too.
    const terminate = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      if (child.stdin) child.stdin.end();
      else child.kill("SIGTERM");
    };

    const stop = async () => {
      const browser = await launched.catch(() => undefined);
      await browser?.close().catch(constVoid);
      terminate();
      await NodeFSP.rm(readyFile, { force: true }).catch(constVoid);
    };

    const launched = (async () => {
      await NodeFSP.mkdir(this.options.runDir, { recursive: true });
      const [command, args] = obscuraCommand(
        binary,
        obscuraServeArgs(readyFile),
        this.options.platform,
      );
      child = spawn(command, args, {
        stdio: [command === binary ? "ignore" : "pipe", "ignore", "pipe"],
      });
      child.stdin?.on("error", constVoid);
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2_000);
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        exited =
          error.code === "ENOENT"
            ? `Obscura was not found at ${binary}. Set its path in Settings.`
            : `Obscura failed to start: ${error.message}`;
      });
      child.once("exit", (code, signal) => {
        exited ??=
          code === 127 || code === 126
            ? `Obscura could not run from ${binary}. Set its path in Settings.`
            : `Obscura exited (${signal ?? `code ${code}`}) ${stderr.trim()}`.trim();
        child?.stdin?.end();
        if (this.instance === instance) this.instance = undefined;
      });

      const port = await waitForReadyFile(readyFile, () => exited);
      const connect =
        this.options.connect ??
        ((endpoint: string) => loadPlaywright().chromium.connectOverCDP(endpoint));
      const browser = await connect(`ws://127.0.0.1:${port}/devtools/browser`);
      adaptWire(browser);
      browser.on("disconnected", () => {
        if (this.instance === instance) this.instance = undefined;
        terminate();
      });
      return browser;
    })();

    const instance: Instance = { binary, browser: launched, stop };
    void launched.catch(() => {
      if (this.instance === instance) this.instance = undefined;
      void stop();
    });
    return instance;
  }

  private retireWhenIdle(instance: Instance) {
    if (this.closed || this.instance !== instance) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => void this.retire(instance, false),
      this.options.idleMs ?? IDLE_MS,
    );
    this.idleTimer.unref();
  }

  private async retire(instance: Instance, force: boolean) {
    const browser = await instance.browser.catch(() => undefined);
    if (!force && browser && browser.contexts().length > 0) return;
    if (this.instance === instance) this.instance = undefined;
    await instance.stop();
  }
}

export interface CdpMessage {
  readonly id?: number;
  readonly sessionId?: string;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly message: string };
}

/** Chromium's name for an Obscura fetch failure, so ServerBrowser reports it like any net error. */
export const obscuraNetError = (message: string) => {
  if (/dns|lookup|resolve/i.test(message)) return "net::ERR_NAME_NOT_RESOLVED";
  if (/timed? ?out/i.test(message)) return "net::ERR_TIMED_OUT";
  if (/certificate|tls|ssl/i.test(message)) return "net::ERR_CERT_AUTHORITY_INVALID";
  if (/error sending request|connect|refused/i.test(message)) return "net::ERR_CONNECTION_REFUSED";
  return "net::ERR_FAILED";
};

/**
 * Makes failed and stopped navigations look like Chromium's on the wire: Obscura fails
 * `Page.navigate` and then commits the unreachable URL, where Chromium answers with `errorText`, a
 * failed document request and its error page. Obscura has no `Page.stopLoading`, so Stop settles here.
 */
export const createObscuraWire = () => {
  const navigations = new Map<number, { sessionId?: string; url: string; frameId?: string }>();
  const failedCommits = new Map<string, string>();
  let failures = 0;
  return {
    /** A reply to answer locally instead of sending, or undefined to send the message on. */
    outgoing(message: CdpMessage): CdpMessage | undefined {
      if (message.id === undefined) return undefined;
      if (message.method === "Page.stopLoading") {
        return {
          id: message.id,
          ...(message.sessionId ? { sessionId: message.sessionId } : {}),
          result: {},
        };
      }
      if (message.method === "Page.navigate" && typeof message.params?.url === "string") {
        navigations.set(message.id, {
          ...(message.sessionId ? { sessionId: message.sessionId } : {}),
          url: message.params.url,
          ...(typeof message.params.frameId === "string"
            ? { frameId: message.params.frameId }
            : {}),
        });
      }
      return undefined;
    },
    incoming(message: CdpMessage): ReadonlyArray<CdpMessage> {
      const session = message.sessionId ? { sessionId: message.sessionId } : {};
      if (message.id !== undefined) {
        const navigation = navigations.get(message.id);
        if (!navigation) return [message];
        navigations.delete(message.id);
        if (!message.error || !/network error/i.test(message.error.message)) return [message];
        const errorText = obscuraNetError(message.error.message);
        const requestId = `obscura-failed-${++failures}`;
        const timestamp = Date.now() / 1000;
        failedCommits.set(message.sessionId ?? "", navigation.url);
        return [
          {
            ...session,
            method: "Network.requestWillBeSent",
            params: {
              requestId,
              loaderId: requestId,
              documentURL: navigation.url,
              request: { url: navigation.url, method: "GET", headers: {} },
              timestamp,
              wallTime: timestamp,
              initiator: { type: "other" },
              type: "Document",
              ...(navigation.frameId ? { frameId: navigation.frameId } : {}),
            },
          },
          {
            ...session,
            method: "Network.loadingFailed",
            params: { requestId, timestamp, type: "Document", errorText, canceled: false },
          },
          {
            id: message.id,
            ...session,
            result: { frameId: navigation.frameId ?? "", loaderId: requestId, errorText },
          },
        ];
      }
      if (message.method === "Page.frameNavigated") {
        const frame = message.params?.frame as Record<string, unknown> | undefined;
        const failed = failedCommits.get(message.sessionId ?? "");
        if (frame && !frame.parentId && failed !== undefined && frame.url === failed) {
          failedCommits.delete(message.sessionId ?? "");
          return [
            {
              ...message,
              params: {
                ...message.params,
                frame: { ...frame, url: "chrome-error://chromewebdata/", unreachableUrl: failed },
              },
            },
          ];
        }
      }
      return [message];
    },
  };
};

interface WireTransport {
  send: (message: CdpMessage) => void;
  onmessage?: ((message: CdpMessage) => void) | undefined;
}

/** Splices createObscuraWire into Playwright's in-process CDP transport, as ServerBrowserContexts' badge stub reaches its sessions. */
const adaptWire = (browser: Browser) => {
  const { _connection: connection } = browser as unknown as {
    readonly _connection?: { readonly toImpl?: (client: unknown) => unknown };
  };
  const impl = connection?.toImpl?.(browser) as
    | { readonly _connection?: { readonly _transport?: WireTransport } }
    | undefined;
  const transport = impl?._connection?._transport;
  const receive = transport?.onmessage;
  if (!transport || !receive) return;
  const wire = createObscuraWire();
  const send = transport.send.bind(transport);
  transport.onmessage = (message) => {
    for (const each of wire.incoming(message)) receive(each);
  };
  transport.send = (message) => {
    const reply = wire.outgoing(message);
    if (reply) queueMicrotask(() => transport.onmessage?.(reply));
    else send(message);
  };
};

type CdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

/** Retries a CDP call in a form Obscura accepts, or undefined when no fallback applies. */
export const obscuraCdpFallback = (
  method: string,
  params: Record<string, unknown> | undefined,
  error: unknown,
): Record<string, unknown> | undefined => {
  const message = error instanceof Error ? error.message : String(error);
  // Obscura cannot run an isolated-world script in the current document, only in new ones.
  if (
    method === "Page.addScriptToEvaluateOnNewDocument" &&
    params?.runImmediately === true &&
    message.includes("Immediate scripts in isolated worlds are not supported")
  ) {
    return { ...params, runImmediately: false };
  }
  return undefined;
};

type Screencasts = Set<() => void>;
const pageScreencasts = new WeakMap<object, Screencasts>();

/**
 * Obscura paints screencast frames only after a command, never after a load the page did on its
 * own, so a viewer that attached to a blank tab would keep showing white. Restarting the screencast
 * paints the loaded page.
 */
const screencastsOf = (target: Page | Frame): Screencasts | undefined => {
  if (!("mainFrame" in target)) return undefined;
  let screencasts = pageScreencasts.get(target);
  if (!screencasts) {
    const created: Screencasts = new Set();
    screencasts = created;
    pageScreencasts.set(target, created);
    target.on("load", () => {
      for (const restart of created) restart();
    });
  }
  return screencasts;
};

const SETTLED_BINDING = "__t3ObscuraSettled";
const SETTLED_STORE = 'globalThis[Symbol.for("t3.obscura.settled")]';

/** Starts a promise without awaiting it, recording its outcome and announcing it through a binding. */
export const settleInBackground = (id: string, expression: string) =>
  `(() => { const store = (${SETTLED_STORE} ??= new Map()); store.set(${JSON.stringify(id)}, undefined); Promise.resolve((\n${expression}\n)).then((value) => store.set(${JSON.stringify(id)}, { value }), (error) => store.set(${JSON.stringify(id)}, { error })).finally(() => globalThis.${SETTLED_BINDING}(${JSON.stringify(id)})); return true; })()`;

/** True while the document that started the promise is still there. */
export const stillPending = (id: string) => `${SETTLED_STORE}?.has(${JSON.stringify(id)}) === true`;

/** Reads a settled outcome back, throwing a rejection so it reports as the original call would. */
export const readSettled = (id: string) =>
  `(() => { const store = ${SETTLED_STORE}; const outcome = store?.get(${JSON.stringify(id)}); store?.delete(${JSON.stringify(id)}); if (!outcome) throw new Error("Execution context was destroyed."); if ("error" in outcome) throw outcome.error; return outcome.value; })()`;

/**
 * Obscura answers a connection's commands one at a time, so a Runtime.evaluate awaiting a long
 * promise (ServerBrowser's title watch waits for the next title) would stall every later command,
 * snapshots included, for 30 seconds. Run the promise in the page and wait for its binding instead.
 */
const evaluateWithoutBlocking = async (
  send: CdpSend,
  session: CDPSession,
  target: Page | Frame,
  params: Record<string, unknown>,
) => {
  const id = NodeCrypto.randomUUID();
  const context = params.contextId === undefined ? {} : { contextId: params.contextId };
  await send("Runtime.addBinding", {
    name: SETTLED_BINDING,
    ...(params.contextId === undefined ? {} : { executionContextId: params.contextId }),
  });
  const page = "mainFrame" in target ? target : target.page();
  const settled = new Promise<void>((resolve) => {
    const finish = () => {
      session.off("Runtime.bindingCalled", onBinding);
      page.off("framenavigated", onNavigated);
      page.off("close", finish);
      resolve();
    };
    const onBinding = (event: { readonly name: string; readonly payload: string }) => {
      if (event.name === SETTLED_BINDING && event.payload === id) finish();
    };
    // A new document takes the promise with it; a same-document route change (pushState) doesn't.
    const onNavigated = (frame: Frame) => {
      if (frame !== page.mainFrame()) return;
      void send("Runtime.evaluate", {
        ...context,
        expression: stillPending(id),
        returnByValue: true,
      })
        .then((probe) => {
          if ((probe as { result?: { value?: unknown } }).result?.value !== true) finish();
        })
        .catch(finish);
    };
    session.on("Runtime.bindingCalled", onBinding);
    page.on("framenavigated", onNavigated);
    page.once("close", finish);
  });
  const started = (await send("Runtime.evaluate", {
    ...context,
    expression: settleInBackground(id, String(params.expression)),
    returnByValue: true,
  })) as { readonly exceptionDetails?: unknown };
  if (started.exceptionDetails !== undefined) return started;
  await settled;
  return send("Runtime.evaluate", {
    ...context,
    expression: readSettled(id),
    ...(params.returnByValue === undefined ? {} : { returnByValue: params.returnByValue }),
  });
};

/** ServerBrowser drives Chromium-only CDP calls through raw sessions; adapt them here, not upstream. */
const adaptCdpSessions = (context: BrowserContext) => {
  const newCDPSession = context.newCDPSession.bind(context);
  context.newCDPSession = async (target) => {
    const session = await newCDPSession(target);
    const send = session.send.bind(session) as CdpSend;
    const screencasts = screencastsOf(target);
    let restart: (() => void) | undefined;
    const adapted: CdpSend = async (method, params) => {
      if (method === "Runtime.evaluate" && params?.awaitPromise === true) {
        return evaluateWithoutBlocking(send, session, target, params);
      }
      let result: unknown;
      try {
        result = await send(method, params);
      } catch (error) {
        const retry = obscuraCdpFallback(method, params, error);
        if (retry === undefined) throw error;
        result = await send(method, retry);
      }
      if (method === "Page.startScreencast" || method === "Page.stopScreencast") {
        if (restart) screencasts?.delete(restart);
        restart =
          method === "Page.startScreencast"
            ? () => void send("Page.startScreencast", params).catch(constVoid)
            : undefined;
        if (restart) screencasts?.add(restart);
      }
      return result;
    };
    (session as unknown as { send: CdpSend }).send = adapted;
    return session;
  };
};

async function waitForReadyFile(file: string, failure: () => string | undefined) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const error = failure();
    if (error) throw new Error(error);
    const text = await NodeFSP.readFile(file, "utf8").catch(() => "");
    // Obscura writes the file atomically, so any content is the whole record.
    if (text) return (JSON.parse(text) as { readonly port: number }).port;
    // ponytail: polls a file Obscura writes once at startup; switch to fs.watch if startup gets slow.
    await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
  }
  throw new Error("Obscura did not start within 15 seconds.");
}

/**
 * Wires Obscura into the server browser: the returned hook supplies an Obscura context while the
 * setting is on and the binary exists, otherwise undefined so Chromium launches as usual.
 * Profiles do not persist on Obscura.
 */
export const makeObscuraContextHook = Effect.fn("ObscuraEngine.make")(function* (
  stateDir: string,
  desktopChannel?: { readonly available: boolean },
) {
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  // Hosts without server settings, such as isolated preview tests, keep Chromium.
  if (Option.isNone(settings)) return async (_options?: ContextOptions) => undefined;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let current: ObscuraBrowserSettings | undefined;
  let warnedPath: string | undefined;
  // Checked on every use, so installing or removing Obscura applies without a restart.
  const usableBinary = () => {
    if (!current?.enabled) return undefined;
    const path = resolveObscuraBinary(current);
    if (NodeFS.existsSync(path)) {
      warnedPath = undefined;
      return path;
    }
    if (warnedPath !== path) {
      warnedPath = path;
      runFork(
        Effect.logWarning(`Obscura is on but ${path} does not exist; preview tabs use Chromium.`),
      );
    }
    return undefined;
  };
  const changes = yield* settings.value.subscribeChanges;
  current = yield* settings.value.getSettings.pipe(
    Effect.map((loaded) => loaded.obscuraBrowser),
    Effect.orElseSucceed(() => undefined),
  );
  yield* changes.pipe(
    Stream.runForEach((next) =>
      Effect.sync(() => {
        current = next.obscuraBrowser;
      }),
    ),
    Effect.forkScoped,
  );
  // A desktop-drawn tab runs in Electron's Chromium, so while Obscura is on the server keeps every
  // tab and the desktop streams it like a remote client. ServerBrowser reads this only to decide that.
  if (desktopChannel?.available) {
    Object.defineProperty(desktopChannel, "available", { get: () => usableBinary() === undefined });
  }
  const engine = new ObscuraEngine({
    runDir: NodePath.join(stateDir, "server-browser", "obscura"),
    platform: yield* HostProcess.Platform,
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => engine.close()));
  return async (contextOptions?: ContextOptions): Promise<BrowserContext | undefined> => {
    const binary = usableBinary();
    return binary === undefined ? undefined : engine.newContext(binary, contextOptions);
  };
});
