// oxlint-disable effecttsgo/global-timers -- Hands a real file on disk to a real desktop browser; a fake timer holds a profile removal open.
import * as NodeEvents from "node:events";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import type { Browser, BrowserContext, BrowserType, Cookie } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const launches = {
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
};

const makePage = (onClose: () => void) => {
  const page = Object.assign(new NodeEvents.EventEmitter(), {
    close: async () => {
      onClose();
      page.emit("close");
    },
  });
  return page;
};

const makeContext = (cookies: Cookie[] = []) => {
  const events = new NodeEvents.EventEmitter();
  const pages = new Set<ReturnType<typeof makePage>>();
  let closed = false;
  return {
    on: vi.fn((event: string, listener: (value?: unknown) => void) => events.on(event, listener)),
    pages: vi.fn(() => [...pages]),
    cookies: vi.fn(async () => cookies),
    addCookies: vi.fn(async (_cookies: Cookie[]) => {}),
    addInitScript: vi.fn(async () => {}),
    newPage: vi.fn(async () => {
      const page = makePage(() => pages.delete(page));
      pages.add(page);
      events.emit("page", page);
      return page;
    }),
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

  it("closes a profile's browser only after it has held no page for the idle period", async () => {
    vi.useFakeTimers();
    try {
      const idle = makeContext();
      const fresh = makeContext();
      launches.persistent
        .mockResolvedValueOnce(idle as unknown as BrowserContext)
        .mockResolvedValueOnce(fresh as unknown as BrowserContext);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const first = await (await pool.contextFor("default")).newPage();
      await vi.advanceTimersByTimeAsync(20);
      expect(idle.close, "closed under an open page").not.toHaveBeenCalled();
      await first.close();
      await vi.advanceTimersByTimeAsync(9);
      const reused = await pool.contextFor("default");
      await vi.advanceTimersByTimeAsync(9);
      expect(idle.close, "closed while a tab was being opened").not.toHaveBeenCalled();
      await (await reused.newPage()).close();
      await vi.advanceTimersByTimeAsync(10);
      expect(idle.close, "outlived its last page").toHaveBeenCalledOnce();
      expect(await pool.contextFor("default")).toBe(fresh);
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a profile signed in across an idle close until the profile is cleared", async () => {
    vi.useFakeTimers();
    try {
      const session: Cookie = {
        name: "session",
        value: "1",
        domain: "127.0.0.1",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      };
      // Chrome drops only cookies without an expiry when it exits.
      const idle = makeContext([session, { ...session, name: "stored", expires: 4e9 }]);
      const reopened = makeContext([session]);
      const cleared = makeContext();
      for (const context of [idle, reopened, cleared])
        launches.persistent.mockResolvedValueOnce(context as unknown as BrowserContext);
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      await pool.contextFor("default");
      await vi.advanceTimersByTimeAsync(10);
      expect(await pool.contextFor("default")).toBe(reopened);
      expect(reopened.addCookies).toHaveBeenCalledExactlyOnceWith([session]);
      await vi.advanceTimersByTimeAsync(10);
      expect(reopened.close).toHaveBeenCalledOnce();
      await pool.clearProfile("default");
      expect(await pool.contextFor("default")).toBe(cleared);
      expect(cleared.addCookies).not.toHaveBeenCalled();
      await pool.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reopens, clears and shuts down only after an idle profile's browser has exited", async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const exits: PromiseWithResolvers<void>[] = [];
      launches.persistent.mockImplementation(async () => {
        order.push("launched");
        const context = makeContext();
        const exited = Promise.withResolvers<void>();
        exits.push(exited);
        context.close.mockImplementationOnce(async () => {
          await exited.promise;
          order.push("exited");
        });
        return context as unknown as BrowserContext;
      });
      launches.rm.mockImplementationOnce(async () => {
        order.push("removed");
      });
      const pool = new ServerBrowserContexts({ ...options(), idleBrowserMs: 10 });
      const settle = async (next: Promise<unknown>) => {
        await vi.advanceTimersByTimeAsync(0);
        exits.at(-1)!.resolve();
        await next;
      };
      await pool.contextFor("default");
      await vi.advanceTimersByTimeAsync(10);
      // Chrome locks a profile's folder, so a second one cannot start beside the first.
      await settle(pool.contextFor("default"));
      await vi.advanceTimersByTimeAsync(10);
      await settle(pool.clearProfile("default"));
      expect(order).toEqual(["launched", "exited", "launched", "exited", "removed"]);
      await pool.contextFor("default");
      await vi.advanceTimersByTimeAsync(10);
      await settle(pool.close().then(() => order.push("closed")));
      expect(order.slice(5)).toEqual(["launched", "exited", "closed"]);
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

  it("keeps human profiles persistent without sharing their storage with agents", async () => {
    const human = makeContext();
    const browser = makeBrowser();
    launches.persistent.mockResolvedValue(human as unknown as BrowserContext);
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const { configuration, release } = withLauncher();
    const pool = new ServerBrowserContexts(configuration);
    const persistent = await pool.contextFor("work/team");
    expect(await pool.contextFor("work/team")).toBe(persistent);
    expect(await pool.contextFor("work/team", "agent")).not.toBe(persistent);
    expect(launches.persistent).toHaveBeenCalledExactlyOnceWith(
      "/test/profiles/work%2Fteam",
      expect.objectContaining({ chromiumSandbox: true, executablePath: "/test/chromium-launcher" }),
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
