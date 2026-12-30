// oxlint-disable effecttsgo/global-timers -- Hands a real file on disk to a real desktop browser; a fake timer holds a profile removal open.
import * as NodeEvents from "node:events";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import { chromium, type Browser, type BrowserContext, type BrowserType } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const launches = {
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
};

const makeContext = () => {
  const events = new NodeEvents.EventEmitter();
  let closed = false;
  return {
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    pages: vi.fn(() => []),
    addInitScript: vi.fn(async () => {}),
    newPage: vi.fn(async () => ({ once: vi.fn() })),
    isClosed: () => closed,
    close: vi.fn(async () => {
      if (!closed) {
        closed = true;
        events.emit("close");
      }
    }),
  };
};

const makeBrowser = () => {
  const events = new NodeEvents.EventEmitter();
  const contexts: ReturnType<typeof makeContext>[] = [];
  return {
    created: contexts,
    contexts: () => contexts.filter((context) => !context.isClosed()),
    on: vi.fn((event: string, listener: () => void) => events.on(event, listener)),
    newContext: vi.fn(async () => {
      const context = makeContext();
      contexts.push(context);
      return context as unknown as BrowserContext;
    }),
    close: vi.fn(async () => {
      for (const context of contexts) await context.close();
      events.emit("disconnected");
    }),
  };
};

const options = () => ({
  profilesDir: "/test/profiles",
  executable: vi.fn(async () => "/test/chromium"),
  env: {},
  chrome: { version: "157.0.8103.78", platform: "linux" as NodeJS.Platform },
  browserType: {
    launch: launches.launch,
    launchPersistentContext: launches.persistent,
  },
  fs: {
    mkdir: launches.mkdir,
    rm: launches.rm,
  },
});

const withLauncher = () => {
  const release = vi.fn(async () => {});
  return {
    release,
    configuration: {
      ...options(),
      launcher: vi.fn(async (executable: string) => ({ path: `${executable}-launcher`, release })),
    },
  };
};

beforeEach(() => {
  launches.launch.mockReset();
  launches.persistent.mockReset();
  launches.mkdir.mockClear();
  launches.rm.mockClear();
});

describe("ServerBrowserContexts", () => {
  it("closes the shared browser only after it holds no context for the idle period", async () => {
    vi.useFakeTimers();
    try {
      const first = makeBrowser();
      const second = makeBrowser();
      launches.launch
        .mockResolvedValueOnce(first as unknown as Browser)
        .mockResolvedValueOnce(second as unknown as Browser);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const agent = await pool.contextFor("default", "agent");
      await pool.scratchPage();
      await agent.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await first.created[1]!.close();
      await vi.advanceTimersByTimeAsync(9);
      const next = await pool.contextFor("default", "next");
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await next.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).toHaveBeenCalledOnce();
      await pool.contextFor("default", "later");
      expect(launches.launch).toHaveBeenCalledTimes(2);
      expect(second.newContext).toHaveBeenCalledOnce();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lazily shares one browser across concurrent isolated sessions and reuses each context", async () => {
    const browser = makeBrowser();
    const launch = Promise.withResolvers<Browser>();
    const started = Promise.withResolvers<void>();
    launches.launch.mockImplementation(() => {
      started.resolve();
      return launch.promise;
    });
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    expect(configuration.executable).not.toHaveBeenCalled();
    const first = pool.contextFor("default", "agent-a");
    const again = pool.contextFor("default", "agent-a");
    const second = pool.contextFor("default", "agent-b");
    const incognito = pool.contextFor(INCOGNITO_BROWSER_PROFILE_ID);
    await started.promise;
    // Playwright may retry the same path until the launch settles.
    expect(release).not.toHaveBeenCalled();
    launch.resolve(browser as unknown as Browser);
    const [a, reused, b, privateContext] = await Promise.all([first, again, second, incognito]);
    expect(release).toHaveBeenCalledTimes(1);
    expect(a).toBe(reused);
    expect(new Set([a, b, privateContext]).size).toBe(3);
    expect(launches.launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ executablePath: "/test/chromium-launcher" }),
    );
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    await pool.close();
    expect(browser.close).toHaveBeenCalledTimes(1);
    for (const context of browser.created) expect(context.close).toHaveBeenCalled();
  });

  it("adds to the features Playwright disables instead of replacing them", async () => {
    launches.launch.mockResolvedValue(makeBrowser() as unknown as Browser);
    const browserType = Object.assign(Object.create(chromium), { launch: launches.launch });
    const pool = new ServerBrowserContexts({ ...options(), browserType });
    await pool.contextFor("default", "agent");
    const { args, ignoreDefaultArgs } = launches.launch.mock.calls[0]![0]!;
    expect(args!.filter((arg) => /prox|cache|address-space/.test(arg))).toEqual([]);
    const isFeatures = (arg: string) => arg.startsWith("--disable-features=");
    const replaced = (ignoreDefaultArgs as string[]).filter(isFeatures);
    expect(replaced).toEqual([expect.stringContaining("Translate")]);
    expect(args!.filter(isFeatures)).toEqual([`${replaced[0]},WebAssemblyTrapHandler`]);
    await pool.close();
  });

  it("does not launch Chrome when the relay cannot start", async () => {
    const pool = new ServerBrowserContexts({
      ...options(),
      egressRelay: () => Promise.reject(new Error("no relay")),
    });
    await expect(pool.contextFor("default")).rejects.toThrow("no relay");
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("no relay");
    expect(launches.persistent).not.toHaveBeenCalled();
    expect(launches.launch).not.toHaveBeenCalled();
    await pool.close();
  });

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts({
      ...configuration,
      env: { NO_PROXY: "", no_proxy: "dev.example,.lan.example" },
      egressRelay: async () => ({ port: 4321 }),
    });
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium-launcher" }),
    );
    for (const launch of [
      launches.persistent.mock.calls[0]![1],
      launches.launch.mock.calls[0]![0],
    ]) {
      expect(launch?.args).toEqual(
        expect.arrayContaining([
          "--proxy-server=socks5://127.0.0.1:4321",
          expect.stringMatching(
            /^--proxy-bypass-list=<-loopback>,localhost,.*,fc00::\/7,dev\.example,\.lan\.example$/,
          ),
          // Relayed pages must not count as loopback, or they could read the local network.
          "--ip-address-space-overrides=127.0.0.1:4321=public",
          "--disable-quic",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ]),
      );
    }
    const relayedCache = "/test/profiles/work%2Fteam/relayed-cache";
    expect(launches.persistent.mock.calls[0]![1]?.args).toContain(
      `--disk-cache-dir=${relayedCache}`,
    );
    expect(launches.rm).toHaveBeenCalledWith(relayedCache, { recursive: true, force: true });
    expect(launches.rm.mock.invocationCallOrder[0]).toBeLessThan(
      launches.persistent.mock.invocationCallOrder[0]!,
    );
    expect(release).toHaveBeenCalledTimes(2);
    expect(launches.mkdir).toHaveBeenCalledWith("/test/profiles/work%2Fteam", { recursive: true });
    await pool.close();
    expect(human.close).toHaveBeenCalledTimes(1);
  });

  it("clears a profile by closing its open context before deleting its storage", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const onContextClose = vi.fn();
    const pool = new ServerBrowserContexts({ ...options(), onContextClose });
    const persistent = await pool.contextFor("work/team");
    const agent = await pool.contextFor("work/team", "agent");
    launches.rm.mockImplementationOnce(async () => {
      expect(human.close).toHaveBeenCalledTimes(1);
    });
    await pool.clearProfile("work/team");
    expect(onContextClose).toHaveBeenCalledExactlyOnceWith(persistent);
    expect(launches.rm).toHaveBeenCalledExactlyOnceWith("/test/profiles/work%2Fteam", {
      recursive: true,
      force: true,
    });
    expect(await pool.contextFor("work/team", "agent")).toBe(agent);
    expect(browser.created[0]?.close).not.toHaveBeenCalled();
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    expect(await pool.contextFor("work/team")).not.toBe(persistent);
    await pool.clearProfile("never-opened");
    expect(launches.rm).toHaveBeenLastCalledWith("/test/profiles/never-opened", {
      recursive: true,
      force: true,
    });
    await pool.close();
  });

  it("close waits for an in-flight profile clear to finish", async () => {
    vi.useFakeTimers();
    try {
      launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
      const pool = new ServerBrowserContexts(options());
      await pool.contextFor("work-team");
      const order: string[] = [];
      launches.rm.mockImplementationOnce(async () => {
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- fake timer, advanced below; lets close() settle first if it does not wait for the clear
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("removed");
      });
      const clearing = pool.clearProfile("work-team");
      const closing = pool.close().then(() => order.push("closed"));
      await vi.advanceTimersByTimeAsync(10);
      await Promise.all([clearing, closing]);
      expect(order).toEqual(["removed", "closed"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never launches a profile queued behind a clear once the pool is closing", async () => {
    launches.persistent.mockResolvedValue(makeContext() as unknown as BrowserContext);
    const configuration = options();
    const pool = new ServerBrowserContexts(configuration);
    await pool.contextFor("work-team");
    const clearing = pool.clearProfile("work-team");
    const reopening = pool.contextFor("work-team");
    const closing = pool.close();
    await expect(reopening).rejects.toThrow("The preview browser is closed.");
    await Promise.all([clearing, closing]);
    expect(configuration.executable).toHaveBeenCalledOnce();
    expect(launches.mkdir).toHaveBeenCalledOnce();
    expect(launches.persistent).toHaveBeenCalledOnce();
  });

  it.each([undefined, "default"])(
    "never retries a failed %s launch with the sandbox disabled",
    async (profile) => {
      const launch = profile ? launches.persistent : launches.launch;
      launch.mockRejectedValue(new Error("sandbox unavailable"));
      const pool = new ServerBrowserContexts(options());
      await expect(pool.contextFor(profile ?? INCOGNITO_BROWSER_PROFILE_ID)).rejects.toThrow(
        "sandbox unavailable",
      );
      expect(launch).toHaveBeenCalledTimes(1);
      expect(
        profile ? launches.persistent.mock.calls[0]?.[1] : launches.launch.mock.calls[0]?.[0],
      ).toMatchObject({ chromiumSandbox: true });
      await pool.close();
    },
  );

  it("retries a failed startup on a later request with sandboxing still enabled", async () => {
    const browser = makeBrowser();
    launches.launch
      .mockRejectedValueOnce(new Error("executable unavailable"))
      .mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    await expect(pool.contextFor("default", "agent")).rejects.toThrow("executable unavailable");
    await pool.contextFor("default", "agent");
    expect(launches.launch).toHaveBeenCalledTimes(2);
    expect(launches.launch).toHaveBeenLastCalledWith(
      expect.objectContaining({ chromiumSandbox: true }),
    );
    await pool.close();
  });
});
