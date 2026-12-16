// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Owns Playwright resources and their idle timer outside the Effect runtime.
import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { constVoid } from "effect/Function";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Browser, BrowserContext, BrowserType, CDPSession } from "playwright-core";

import { sandboxDisabled } from "./PreviewBrowserHost.ts";

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const BADGE_STUB = `if (typeof WorkerNavigator === "function") for (const name of ["setAppBadge", "clearAppBadge"]) WorkerNavigator.prototype[name] = () => Promise.resolve();`;

interface CdpSession {
  send(method: string, params?: object): Promise<unknown>;
  createChildSession(...args: ReadonlyArray<unknown>): CdpSession;
}

// The headless shell binds no BadgeService for service workers and kills the renderer of a
// worker that calls navigator.setAppBadge. Playwright resumes each worker itself, so the stub
// can only go in ahead of that resume through its in-process session; without it nothing is stubbed.
const stubWorkerBadges = (client: Browser | BrowserContext) => {
  const { _connection: connection } = client as unknown as {
    readonly _connection?: {
      readonly toImpl?: (
        client: unknown,
      ) =>
        | { readonly _session?: CdpSession; readonly _browser?: { readonly _session?: CdpSession } }
        | undefined;
    };
  };
  const impl = connection?.toImpl?.(client);
  const root = impl?._browser?._session ?? impl?._session;
  if (!root) return;
  const createChildSession = root.createChildSession.bind(root);
  root.createChildSession = (...args) => {
    const session = createChildSession(...args);
    const send = session.send.bind(session);
    session.send = (method, params) => {
      if (method === "Runtime.runIfWaitingForDebugger") {
        void send("Runtime.evaluate", { expression: BADGE_STUB }).catch(constVoid);
      }
      return send(method, params);
    };
    return session;
  };
};

interface Options {
  readonly profilesDir: string;
  readonly executable: () => Promise<string>;
  /**
   * A path that starts `executable`, such as one that moves Chrome out of the server's cgroup.
   * Released after the whole launch call, since Playwright retries the same path after a glibc race.
   */
  readonly launcher?: (
    executable: string,
  ) => Promise<{ readonly path: string; readonly release: () => Promise<void> } | undefined>;
  readonly diagnose?: (executable: string, cause: unknown) => Promise<unknown>;
  readonly env?: NodeJS.ProcessEnv;
  /** Names Chrome in the browser's own user agent, which is all a service worker ever sends. */
  readonly chrome: { readonly version: string; readonly platform: NodeJS.Platform };
  /** Closes the shared browser once it has held no context for this long. */
  readonly idleBrowserMs?: number;
  readonly idleContextMs?: number;
  readonly onContextClose?: (context: BrowserContext) => void;
  readonly browserType?: Pick<BrowserType, "launch" | "launchPersistentContext">;
  readonly fs?: Pick<typeof NodeFSP, "mkdir" | "rm">;
}

const UA_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macOS",
  linux: "Linux",
};

// Chrome froze its user agent apart from the major version.
const UA_SYSTEMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Macintosh; Intel Mac OS X 10_15_7",
  linux: "X11; Linux x86_64",
};

const chromeToken = (major: string) => `Chrome/${major}.0.0.0`;

const chromeUserAgent = (chrome: Options["chrome"]) => {
  const major = /^\d+/.exec(chrome.version)?.[0];
  const system = UA_SYSTEMS[chrome.platform];
  return major && system
    ? `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${chromeToken(major)} Safari/537.36`
    : null;
};

/** Change user agent and Sec-CH-UA together; sites block mismatches. */
const chromeIdentity = (
  browser: { readonly product: string; readonly userAgent: string },
  host: { readonly platform: NodeJS.Platform; readonly arch: string; readonly release: string },
) => {
  // A launch that already named Chrome in the user agent still reports the headless product.
  const version = /^(?:Headless)?Chrome\/((\d+)[\d.]*)/.exec(browser.product);
  const fullVersion = version?.[1];
  const major = version?.[2];
  if (!version || !fullVersion || !major) return null;
  const brands = (names: (version: string) => string) => [
    { brand: "Chromium", version: names(major) },
    { brand: "Google Chrome", version: names(major) },
    { brand: "Not A(Brand", version: names("99") },
  ];
  return {
    userAgent: browser.userAgent.replace(/HeadlessChrome\/[\d.]+/, chromeToken(major)),
    userAgentMetadata: {
      brands: brands((value) => value),
      fullVersionList: brands((value) => (value === major ? fullVersion : `${value}.0.0.0`)),
      platform: UA_PLATFORMS[host.platform] ?? "Unknown",
      platformVersion: host.platform === "linux" ? host.release : "",
      architecture: host.arch.startsWith("arm") ? "arm" : "x86",
      bitness: host.arch.endsWith("64") ? "64" : "32",
      model: "",
      mobile: false,
      wow64: false,
    },
  };
};

export const presentAsChrome = async (
  cdp: CDPSession,
  host: { readonly platform: NodeJS.Platform; readonly arch: string },
) => {
  const browser = await cdp.send("Browser.getVersion");
  const identity = chromeIdentity(browser, { ...host, release: NodeOS.release() });
  if (identity) await cdp.send("Emulation.setUserAgentOverride", identity);
};

export class ServerBrowserContexts {
  private readonly options: Options;
  private readonly contexts = new Map<string, Promise<BrowserContext>>();
  private readonly clearing = new Map<string, Promise<void>>();
  private readonly retiring = new Map<
    string,
    { readonly context: BrowserContext; readonly done: Promise<void>; closed: boolean }
  >();
  private readonly sessionCookies = new Map<
    string,
    Awaited<ReturnType<BrowserContext["cookies"]>>
  >();
  private readonly contextIdleTimers = new Map<BrowserContext, ReturnType<typeof setTimeout>>();
  private readonly pendingContextUses = new Map<string, number>();
  private browser: Promise<Browser> | undefined;
  private closing: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSharedContexts = 0;

  constructor(options: Options) {
    this.options = options;
  }

  private chromium() {
    return this.options.browserType ?? loadPlaywright().chromium;
  }

  private fs() {
    return this.options.fs ?? NodeFSP;
  }

  private async launchOptions() {
    const executable = await this.options.executable();
    const env = this.options.env ?? process.env;
    // A page's override never reaches its workers, so the browser itself must name Chrome.
    const userAgent = chromeUserAgent(this.options.chrome);
    return {
      executable,
      env,
      args: [
        "--disable-gpu",
        "--force-device-scale-factor=2",
        "--disable-blink-features=AutomationControlled",
        ...(userAgent ? [`--user-agent=${userAgent}`] : []),
      ],
      ignoreDefaultArgs: ["--enable-automation"],
      headless: true,
      // Only an explicit operator opt-out disables sandboxing. Launch errors never do.
      chromiumSandbox: !sandboxDisabled(env),
    };
  }

  private async launch<A>(executable: string, start: (executablePath: string) => Promise<A>) {
    let release: (() => Promise<void>) | undefined;
    try {
      const launcher = await this.options.launcher?.(executable);
      release = launcher?.release;
      return await start(launcher?.path ?? executable);
    } catch (cause) {
      throw (await this.options.diagnose?.(executable, cause)) ?? cause;
    } finally {
      await release?.().catch(constVoid);
    }
  }

  private sharedBrowser() {
    if (!this.browser) {
      const launched = this.launchOptions().then(async ({ executable, ...options }) => {
        const chromium = this.chromium();
        const browser = await this.launch(executable, (executablePath) =>
          chromium.launch({ ...options, executablePath }),
        );
        stubWorkerBadges(browser);
        browser.on("disconnected", () => {
          if (this.browser === launched) this.browser = undefined;
        });
        return browser;
      });
      this.browser = launched;
      void launched.catch(() => {
        if (this.browser === launched) this.browser = undefined;
      });
    }
    return this.browser;
  }

  private async sharedContext(options?: Parameters<Browser["newContext"]>[0]) {
    clearTimeout(this.idleTimer);
    this.pendingSharedContexts++;
    const launched = this.sharedBrowser();
    try {
      const context = await (await launched).newContext(options);
      context.on("close", () => this.retireWhenIdle(launched));
      return context;
    } finally {
      this.pendingSharedContexts--;
      this.retireWhenIdle(launched);
    }
  }

  private retireWhenIdle(launched: Promise<Browser>) {
    const delay = this.options.idleBrowserMs;
    if (delay === undefined || this.closing || this.pendingSharedContexts > 0) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.retire(launched), delay);
    this.idleTimer.unref();
  }

  private async retire(launched: Promise<Browser>) {
    const browser = await launched.catch(() => undefined);
    if (!browser || this.browser !== launched || this.pendingSharedContexts > 0) return;
    if (browser.contexts().length > 0) return;
    // Cleared first, so a request during the close launches a fresh browser.
    this.browser = undefined;
    await browser.close().catch(constVoid);
  }

  private cancelContextRetirement(context: BrowserContext) {
    clearTimeout(this.contextIdleTimers.get(context));
    this.contextIdleTimers.delete(context);
  }

  private retireContext(key: string, context: BrowserContext, retire: () => Promise<void>) {
    const retiring = {
      context,
      closed: false,
      done: Promise.resolve()
        .then(retire)
        .catch((cause: unknown) => {
          if (!retiring.closed) throw cause;
        })
        .then(() => {
          if (this.retiring.get(key) === retiring) this.retiring.delete(key);
        }),
    };
    this.retiring.set(key, retiring);
    return retiring.done;
  }

  private retireContextWhenIdle(
    profileId: string,
    isolationKey: string | undefined,
    pending: Promise<BrowserContext>,
    context: BrowserContext,
  ) {
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    this.cancelContextRetirement(context);
    const delay = this.options.idleContextMs;
    if (
      delay === undefined ||
      this.closing ||
      this.contexts.get(key) !== pending ||
      this.pendingContextUses.has(key) ||
      context.pages().length > 0
    )
      return;
    const timer = setTimeout(() => {
      this.contextIdleTimers.delete(context);
      if (
        this.closing ||
        this.contexts.get(key) !== pending ||
        this.pendingContextUses.has(key) ||
        context.pages().length > 0
      )
        return;
      void this.retireContext(key, context, async () => {
        if (isolationKey === undefined && profileId !== INCOGNITO_BROWSER_PROFILE_ID) {
          // Chrome drops session cookies on exit, even for a persistent profile.
          const cookies = await context.cookies().catch(() => undefined);
          if (
            !cookies ||
            this.closing ||
            this.contexts.get(key) !== pending ||
            this.pendingContextUses.has(key) ||
            context.pages().length > 0
          )
            return;
          this.sessionCookies.set(
            key,
            cookies.filter((cookie) => cookie.expires === -1),
          );
        }
        await context.close();
      })
        .then(() => {
          this.retireContextWhenIdle(profileId, isolationKey, pending, context);
        })
        .catch(constVoid);
    }, delay);
    timer.unref();
    this.contextIdleTimers.set(context, timer);
  }

  async withContext<A>(
    profileId: string,
    isolationKey: string | undefined,
    use: (context: BrowserContext) => Promise<A>,
  ): Promise<A> {
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    this.pendingContextUses.set(key, (this.pendingContextUses.get(key) ?? 0) + 1);
    let pending: Promise<BrowserContext> | undefined;
    let context: BrowserContext | undefined;
    try {
      await this.retiring.get(key)?.done;
      pending = this.contextFor(profileId, isolationKey);
      context = await pending;
      this.cancelContextRetirement(context);
      return await use(context);
    } finally {
      const remaining = (this.pendingContextUses.get(key) ?? 1) - 1;
      if (remaining === 0) this.pendingContextUses.delete(key);
      else this.pendingContextUses.set(key, remaining);
      if (context && pending) this.retireContextWhenIdle(profileId, isolationKey, pending, context);
    }
  }

  contextFor(profileId: string, isolationKey?: string): Promise<BrowserContext> {
    if (this.closing) return Promise.reject(new Error("The preview browser is closed."));
    const key = JSON.stringify([profileId, isolationKey ?? null]);
    const retiring = this.retiring.get(key);
    if (retiring) return retiring.done.then(() => this.contextFor(profileId, isolationKey));
    const cached = this.contexts.get(key);
    if (cached) return cached;
    const cleared = this.clearing.get(key)?.catch(constVoid) ?? Promise.resolve();
    const pending = cleared
      .then(() => this.retiring.get(key)?.done)
      .then(() => {
        if (this.closing) throw new Error("The preview browser is closed.");
        return this.createContext(profileId, isolationKey);
      })
      .then(async (context) => {
        context.on("close", () => {
          this.cancelContextRetirement(context);
          if (this.contexts.get(key) === pending) this.contexts.delete(key);
          const retiring = this.retiring.get(key);
          if (retiring?.context === context) retiring.closed = true;
          this.options.onContextClose?.(context);
        });
        for (const page of context.pages()) await page.close().catch(constVoid);
        const cookies = this.sessionCookies.get(key);
        try {
          if (cookies?.length && !this.closing) await context.addCookies(cookies);
          if (this.closing) throw new Error("The preview browser is closed.");
        } catch (cause) {
          await this.retireContext(key, context, () => context.close()).catch(constVoid);
          throw cause;
        }
        this.sessionCookies.delete(key);
        context.on("page", (page) => {
          this.cancelContextRetirement(context);
          page.once("close", () =>
            this.retireContextWhenIdle(profileId, isolationKey, pending, context),
          );
        });
        this.retireContextWhenIdle(profileId, isolationKey, pending, context);
        return context;
      });
    this.contexts.set(key, pending);
    void pending.catch(() => {
      if (this.contexts.get(key) === pending) this.contexts.delete(key);
    });
    return pending;
  }

  private async createContext(profileId: string, isolationKey?: string) {
    const contextOptions = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 };
    if (isolationKey !== undefined || profileId === INCOGNITO_BROWSER_PROFILE_ID) {
      return this.sharedContext(contextOptions);
    }
    const directory = this.profileDirectory(profileId);
    await this.fs().mkdir(directory, { recursive: true });
    const { executable, ...options } = await this.launchOptions();
    const chromium = this.chromium();
    const context = await this.launch(executable, (executablePath) =>
      chromium.launchPersistentContext(directory, {
        ...options,
        ...contextOptions,
        executablePath,
      }),
    );
    stubWorkerBadges(context);
    return context;
  }

  profileDirectory(profileId: string) {
    const encoded = encodeURIComponent(profileId);
    return NodePath.join(
      this.options.profilesDir,
      profileId === "." || profileId === ".." ? encoded.replaceAll(".", "%2E") : encoded,
    );
  }

  async hasProfile(profileId: string) {
    return NodeFSP.access(this.profileDirectory(profileId)).then(
      () => true,
      () => false,
    );
  }

  async scratchPage() {
    if (this.closing) throw new Error("The preview browser is closed.");
    const context = await this.sharedContext();
    try {
      const page = await context.newPage();
      page.once("close", () => void context.close().catch(constVoid));
      return page;
    } catch (cause) {
      await context.close().catch(constVoid);
      throw cause;
    }
  }

  async openDebugContext(directory: string) {
    const { executable, ...options } = await this.launchOptions();
    const chromium = this.chromium();
    const context = await this.launch(executable, (executablePath) =>
      chromium.launchPersistentContext(directory, {
        ...options,
        executablePath,
        args: [
          ...options.args,
          "--remote-debugging-address=127.0.0.1",
          "--remote-debugging-port=0",
        ],
      }),
    );
    try {
      const port = Number(
        (await NodeFSP.readFile(NodePath.join(directory, "DevToolsActivePort"), "utf8")).split(
          "\n",
        )[0],
      );
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Chromium did not report a debugging port.");
      }
      return { context, port };
    } catch (cause) {
      await context.close().catch(constVoid);
      throw cause;
    }
  }

  async connectDesktopPage(endpoint: string) {
    const { chromium } = loadPlaywright();
    // Only a same-machine desktop backend gets the browser channel, so uploads can pass file paths.
    const browser = await chromium.connectOverCDP(endpoint, { isLocal: true, timeout: 15_000 });
    const page = browser.contexts().flatMap((context) => context.pages())[0];
    if (!page) {
      await browser.close().catch(constVoid);
      throw new Error("The desktop tab has no page.");
    }
    return { browser, page };
  }

  async clearProfile(profileId: string) {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
    const key = JSON.stringify([profileId, null]);
    const existing = this.clearing.get(key);
    if (existing) return existing;
    const clearing = (async () => {
      const pending = this.contexts.get(key);
      if (pending) this.contexts.delete(key);
      await this.retiring.get(key)?.done;
      if (pending) {
        const context = await pending.catch(() => undefined);
        if (context && !context.isClosed()) await context.close();
      }
      await this.retiring.get(key)?.done;
      this.sessionCookies.delete(key);
      await this.fs().rm(this.profileDirectory(profileId), { recursive: true, force: true });
    })();
    this.clearing.set(key, clearing);
    try {
      await clearing;
    } finally {
      if (this.clearing.get(key) === clearing) this.clearing.delete(key);
    }
  }

  close() {
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose() {
    clearTimeout(this.idleTimer);
    for (const timer of this.contextIdleTimers.values()) clearTimeout(timer);
    this.contextIdleTimers.clear();
    await Promise.allSettled([
      ...this.clearing.values(),
      ...[...this.contexts.values()].map(async (pending) => (await pending).close()),
    ]);
    await Promise.allSettled(
      [...this.retiring.values()].map(async ({ context, done }) => {
        // A failed Playwright context close can leave it marked closing with its browser alive.
        await done.catch(() => context.browser()?.close());
      }),
    );
    const browser = await this.browser?.catch(() => undefined);
    await browser?.close().catch(constVoid);
    this.contexts.clear();
    this.retiring.clear();
    this.sessionCookies.clear();
  }
}
