// oxlint-disable effecttsgo/global-timers -- Hands a real file on disk to a real desktop browser; a fake timer holds a profile removal open.
import * as NodeEvents from "node:events";

import { INCOGNITO_BROWSER_PROFILE_ID } from "@t3tools/contracts";
import { chromium, type Browser, type BrowserContext, type BrowserType } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";

const launches = vi.hoisted(() => ({
  launch: vi.fn<BrowserType["launch"]>(),
  persistent: vi.fn<BrowserType["launchPersistentContext"]>(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  rm: vi.fn().mockResolvedValue(undefined),
}));
vi.spyOn(chromium, "launch").mockImplementation(launches.launch);
vi.spyOn(chromium, "launchPersistentContext").mockImplementation(launches.persistent);
vi.mock("node:fs/promises", () => ({ mkdir: launches.mkdir, rm: launches.rm }));

const makeContext = () => {
  const events = new NodeEvents.EventEmitter();
  const pages: Array<{ once: ReturnType<typeof vi.fn>; close: () => Promise<void> }> = [];
  let closed = false;
  return {
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) =>
      events.on(event, listener),
    ),
    pages: vi.fn(() => [...pages]),
    newPage: vi.fn(async () => {
      const pageEvents = new NodeEvents.EventEmitter();
      const page = {
        once: vi.fn((event: string, listener: () => void) => pageEvents.once(event, listener)),
        close: async () => {
          const index = pages.indexOf(page);
          if (index < 0) return;
          pages.splice(index, 1);
          pageEvents.emit("close");
        },
      };
      pages.push(page);
      events.emit("page", page);
      return page;
    }),
    isClosed: () => closed,
    browser: vi.fn<BrowserContext["browser"]>(() => null),
    cookies: vi.fn<BrowserContext["cookies"]>().mockResolvedValue([]),
    addCookies: vi.fn<BrowserContext["addCookies"]>().mockResolvedValue(undefined),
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
});

const sessionCookie = {
  name: "session",
  value: "signed-in",
  domain: "preview.invalid",
  path: "/",
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: "Lax" as const,
};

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
  it("retires an empty profile after the idle period without deleting its data or closing live pages", async () => {
    vi.useFakeTimers();
    const first = makeContext();
    const next = makeContext();
    first.cookies.mockResolvedValue([
      sessionCookie,
      { ...sessionCookie, name: "persistent", expires: 2147483647 },
    ]);
    launches.persistent
      .mockResolvedValueOnce(first as unknown as BrowserContext)
      .mockResolvedValueOnce(next as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
    try {
      const context = await pool.contextFor("work");
      const page = await context.newPage();
      const peer = await context.newPage();
      await page.close();
      await vi.advanceTimersByTimeAsync(20);
      expect(first.close).not.toHaveBeenCalled();
      await peer.close();
      await vi.advanceTimersByTimeAsync(9);
      expect(first.close).not.toHaveBeenCalled();
      const reopened = await context.newPage();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).not.toHaveBeenCalled();
      await reopened.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(first.close).toHaveBeenCalledOnce();
      expect(launches.rm).not.toHaveBeenCalled();
      expect(await pool.contextFor("work")).not.toBe(context);
      expect(next.addCookies).toHaveBeenCalledExactlyOnceWith([sessionCookie]);
      await pool.clearProfile("work");
      const cleared = makeContext();
      launches.persistent.mockResolvedValue(cleared as unknown as BrowserContext);
      await pool.contextFor("work");
      expect(cleared.addCookies).not.toHaveBeenCalled();
    } finally {
      await pool.close();
      vi.useRealTimers();
    }
  });

  it("keeps a context usable when its session cookies cannot be read for retirement", async () => {
    vi.useFakeTimers();
    const context = makeContext();
    context.cookies.mockRejectedValueOnce(new Error("cookie capture failed"));
    launches.persistent.mockResolvedValue(context as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
    try {
      await pool.contextFor("work");
      await vi.advanceTimersByTimeAsync(10);
      expect(context.close).not.toHaveBeenCalled();
      await pool.withContext("work", undefined, (active) => active.newPage());
      expect(launches.persistent).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10);
      expect(context.close).not.toHaveBeenCalled();
    } finally {
      await pool.close();
      vi.useRealTimers();
    }
  });

  it("does not reuse or delete a profile whose idle close failed and retains its browser for shutdown", async () => {
    vi.useFakeTimers();
    const context = makeContext();
    const failure = new Error("context close failed");
    const closeBrowser = vi.fn().mockResolvedValue(undefined);
    context.browser.mockReturnValue({ close: closeBrowser } as unknown as Browser);
    context.close.mockRejectedValueOnce(failure);
    launches.persistent.mockResolvedValue(context as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
    try {
      await pool.contextFor("work");
      await vi.advanceTimersByTimeAsync(10);
      await expect(pool.contextFor("work")).rejects.toBe(failure);
      await expect(pool.clearProfile("work")).rejects.toBe(failure);
      expect(launches.persistent).toHaveBeenCalledOnce();
      expect(launches.rm).not.toHaveBeenCalled();
    } finally {
      await pool.close();
      vi.useRealTimers();
    }
    expect(closeBrowser).toHaveBeenCalledOnce();
  });

  it("rearms retirement when a request arriving during cookie capture fails to create a page", async () => {
    vi.useFakeTimers();
    const context = makeContext();
    const cookies = Promise.withResolvers<Awaited<ReturnType<BrowserContext["cookies"]>>>();
    context.cookies.mockReturnValueOnce(cookies.promise);
    launches.persistent.mockResolvedValue(context as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
    try {
      await pool.contextFor("work");
      await vi.advanceTimersByTimeAsync(10);
      expect(context.cookies).toHaveBeenCalledOnce();
      const failure = new Error("page preparation failed");
      const opening = expect(
        pool.withContext("work", undefined, async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      cookies.resolve([]);
      await opening;
      expect(context.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
      expect(context.close).toHaveBeenCalledOnce();
      expect(launches.persistent).toHaveBeenCalledOnce();
    } finally {
      cookies.resolve([]);
      await pool.close();
      vi.useRealTimers();
    }
  });

  it("retains session cookies after a failed restore but does not resurrect them after logout", async () => {
    vi.useFakeTimers();
    const first = makeContext();
    const failed = makeContext();
    const restored = makeContext();
    const loggedOut = makeContext();
    first.cookies.mockResolvedValue([sessionCookie]);
    const failure = new Error("cookie restore failed");
    failed.addCookies.mockRejectedValueOnce(failure);
    launches.persistent
      .mockResolvedValueOnce(first as unknown as BrowserContext)
      .mockResolvedValueOnce(failed as unknown as BrowserContext)
      .mockResolvedValueOnce(restored as unknown as BrowserContext)
      .mockResolvedValueOnce(loggedOut as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
    try {
      await pool.contextFor("work");
      await vi.advanceTimersByTimeAsync(10);
      await expect(pool.contextFor("work")).rejects.toBe(failure);
      expect(failed.close).toHaveBeenCalledOnce();
      await pool.contextFor("work");
      expect(restored.addCookies).toHaveBeenCalledExactlyOnceWith([sessionCookie]);
      await vi.advanceTimersByTimeAsync(10);
      await pool.contextFor("work");
      expect(loggedOut.addCookies).not.toHaveBeenCalled();
    } finally {
      await pool.close();
      vi.useRealTimers();
    }
  });

  it("rejects a context whose cookies finish restoring during shutdown", async () => {
    vi.useFakeTimers();
    const first = makeContext();
    const next = makeContext();
    const restoring = Promise.withResolvers<void>();
    const restored = Promise.withResolvers<void>();
    first.cookies.mockResolvedValue([sessionCookie]);
    next.addCookies.mockImplementation(async () => {
      restoring.resolve();
      await restored.promise;
    });
    launches.persistent
      .mockResolvedValueOnce(first as unknown as BrowserContext)
      .mockResolvedValueOnce(next as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
    try {
      await pool.contextFor("work");
      await vi.advanceTimersByTimeAsync(10);
      const opening = expect(pool.contextFor("work")).rejects.toThrow("closed");
      await restoring.promise;
      const closing = pool.close();
      restored.resolve();
      await Promise.all([opening, closing]);
      expect(next.close).toHaveBeenCalledOnce();
    } finally {
      restored.resolve();
      await pool.close();
      vi.useRealTimers();
    }
  });

  it.each(["reopen", "clear", "shutdown", "clear-and-shutdown"])(
    "retains a browser when restoring cookies and closing its context both fail during %s",
    async (action) => {
      vi.useFakeTimers();
      const first = makeContext();
      const next = makeContext();
      const restoring = Promise.withResolvers<void>();
      const restored = Promise.withResolvers<void>();
      const restoreFailure = new Error("cookie restore failed");
      const closeFailure = new Error("context close failed");
      const closeBrowser = vi.fn().mockResolvedValue(undefined);
      first.cookies.mockResolvedValue([sessionCookie]);
      next.browser.mockReturnValue({ close: closeBrowser } as unknown as Browser);
      next.close.mockRejectedValue(closeFailure);
      next.addCookies.mockImplementation(async () => {
        restoring.resolve();
        await restored.promise;
        throw restoreFailure;
      });
      launches.persistent
        .mockResolvedValueOnce(first as unknown as BrowserContext)
        .mockResolvedValue(next as unknown as BrowserContext);
      const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
      try {
        await pool.contextFor("work");
        await vi.advanceTimersByTimeAsync(10);
        const opening = expect(pool.contextFor("work")).rejects.toBe(restoreFailure);
        await restoring.promise;
        const clearing =
          action === "clear" || action === "clear-and-shutdown"
            ? expect(pool.clearProfile("work")).rejects.toBe(closeFailure)
            : Promise.resolve();
        const closing =
          action === "shutdown" || action === "clear-and-shutdown"
            ? pool.close()
            : Promise.resolve();
        restored.resolve();
        await Promise.all([opening, clearing, closing]);
        if (action === "reopen") {
          await expect(pool.contextFor("work")).rejects.toBe(closeFailure);
        }
        expect(launches.persistent).toHaveBeenCalledTimes(2);
        expect(launches.rm).not.toHaveBeenCalled();
      } finally {
        restored.resolve();
        await pool.close();
        vi.useRealTimers();
      }
      expect(closeBrowser).toHaveBeenCalledOnce();
    },
  );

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

  it("keeps an empty context alive while a page is being prepared", async () => {
    vi.useFakeTimers();
    const context = makeContext();
    launches.persistent.mockResolvedValue(context as unknown as BrowserContext);
    const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    try {
      const opening = pool.withContext("work", undefined, async (context) => {
        preparing.resolve();
        await prepared.promise;
        return context.newPage();
      });
      await preparing.promise;
      await vi.advanceTimersByTimeAsync(30);
      expect(context.close).not.toHaveBeenCalled();
      prepared.resolve();
      const page = await opening;
      await vi.advanceTimersByTimeAsync(10);
      expect(context.close).not.toHaveBeenCalled();
      await page.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(context.close).toHaveBeenCalledOnce();
    } finally {
      prepared.resolve();
      await pool.close();
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "waits for idle retirement before reopening a profile (clear: %s)",
    async (clear) => {
      vi.useFakeTimers();
      const first = makeContext();
      const next = makeContext();
      first.cookies.mockResolvedValue([sessionCookie]);
      const closed = Promise.withResolvers<void>();
      const close = first.close.getMockImplementation()!;
      first.close.mockImplementation(async () => {
        await closed.promise;
        await close();
      });
      launches.persistent
        .mockResolvedValueOnce(first as unknown as BrowserContext)
        .mockResolvedValueOnce(next as unknown as BrowserContext);
      const pool = new ServerBrowserContexts({ ...options(), idleContextMs: 10 });
      try {
        await pool.contextFor("work");
        await vi.advanceTimersByTimeAsync(10);
        expect(first.close).toHaveBeenCalledOnce();
        const clearing = clear ? pool.clearProfile("work") : Promise.resolve();
        const reopening = pool.withContext("work", undefined, (context) => context.newPage());
        await vi.advanceTimersByTimeAsync(10);
        expect(launches.persistent).toHaveBeenCalledTimes(1);
        expect(launches.rm).not.toHaveBeenCalled();
        closed.resolve();
        await clearing;
        await reopening;
        expect(launches.persistent).toHaveBeenCalledTimes(2);
        expect(launches.rm).toHaveBeenCalledTimes(clear ? 1 : 0);
        expect(next.close).not.toHaveBeenCalled();
        expect(next.addCookies.mock.calls).toEqual(clear ? [] : [[[sessionCookie]]]);
      } finally {
        closed.resolve();
        await pool.close();
        vi.useRealTimers();
      }
    },
  );

  it("closes a scratch context when creating its page fails", async () => {
    const browser = makeBrowser();
    launches.launch.mockResolvedValue(browser as unknown as Browser);
    const pool = new ServerBrowserContexts(options());
    const peer = await pool.contextFor("default", "peer");
    const context = await browser.newContext();
    const failure = new Error("newPage failed");
    browser.created[1]!.newPage.mockRejectedValueOnce(failure);
    browser.newContext.mockResolvedValueOnce(context);
    try {
      await expect(pool.scratchPage()).rejects.toBe(failure);
      expect(context.close).toHaveBeenCalledOnce();
      expect(browser.contexts()).toEqual([peer]);
      expect(peer.close).not.toHaveBeenCalled();
      expect(browser.close).not.toHaveBeenCalled();
    } finally {
      await pool.close();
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
