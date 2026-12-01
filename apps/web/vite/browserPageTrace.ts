import type { Page } from "playwright";
import { PlaywrightBrowserProvider, playwright } from "vite-plus/test/browser-playwright";

export function tracedPlaywright() {
  const provider = playwright({ launchOptions: { args: ["--enable-logging=stderr"] } });
  return {
    ...provider,
    providerFactory(project: Parameters<typeof provider.providerFactory>[0]) {
      const browser = provider.providerFactory(project);
      if (!(browser instanceof PlaywrightBrowserProvider)) {
        throw new Error("Page tracing requires the Playwright browser provider.");
      }
      const openPage = browser.openPage.bind(browser);
      browser.openPage = async (session, url, options) => {
        await openPage(session, url, options);
        tracePage(browser.getPage(session), session);
      };
      return browser;
    },
  } satisfies typeof provider;
}

function tracePage(page: Page, session: string) {
  const report = (event: string, details: Record<string, unknown> = {}) => {
    console.error(
      `[web-test-page] ${JSON.stringify({ at: new Date().toISOString(), session, event, ...details })}`,
    );
  };
  const path = (url: string) => url.split(/[?#]/, 1)[0];
  const close = page.close.bind(page);
  let closeRequest: Error | undefined;
  let stop = () => {};
  let stopped = false;
  page.close = (options) => {
    closeRequest ??= new Error("Playwright page.close()");
    return close(options);
  };
  page.once("close", () => {
    report("close", { url: path(page.url()), caller: closeRequest?.stack });
    stopped = true;
    stop();
  });
  page.once("crash", () => {
    report("crash", { url: path(page.url()) });
    stopped = true;
    stop();
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) report("navigate", { url: path(frame.url()) });
  });
  page.on("pageerror", (error) => report("pageerror", { error: error.stack?.slice(0, 900) }));
  report("opened", { url: path(page.url()) });

  void sample().catch((error: unknown) => {
    if (!stopped) report("metrics-error", { error: String(error) });
  });

  async function sample() {
    const cdp = await page.context().newCDPSession(page);
    if (stopped) {
      await cdp.detach().catch(() => {});
      return;
    }
    await cdp.send("Performance.enable");
    let pending = false;
    const tick = async () => {
      if (pending || stopped) return;
      pending = true;
      try {
        const { metrics } = await cdp.send("Performance.getMetrics");
        const values = new Map(metrics.map(({ name, value }) => [name, value]));
        if (!stopped) {
          report("metrics", {
            heapUsed: values.get("JSHeapUsedSize"),
            heapTotal: values.get("JSHeapTotalSize"),
            nodes: values.get("Nodes"),
            documents: values.get("Documents"),
          });
        }
      } catch (error) {
        if (!stopped) report("metrics-error", { error: String(error) });
      } finally {
        pending = false;
      }
    };
    const timer = setInterval(() => void tick(), 10_000).unref();
    stop = () => {
      clearInterval(timer);
      void cdp.detach().catch(() => {});
    };
    if (stopped) stop();
    else void tick();
  }
}
