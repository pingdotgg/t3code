// oxlint-disable effecttsgo/node-builtin-import -- Resolves the packaged Chrome extension to its real on-disk path.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import type { StagehandBrowserAction } from "@t3tools/contracts";
import type { CDPSession, Page } from "playwright-core";
import { leaseStagehandTab } from "./StagehandCdp.ts";
import { runSnapshotActions, actionSnapshotsFor } from "./StagehandSnapshotActions.ts";

const CLOSE_GRACE_MS = 1_000;

async function allowCloseGrace(close: Promise<unknown>) {
  const timer = new AbortController();
  try {
    await Promise.race([
      close,
      NodeTimersPromises.setTimeout(CLOSE_GRACE_MS, undefined, {
        signal: timer.signal,
        ref: false,
      }),
    ]);
  } finally {
    timer.abort();
  }
}

export async function connectStagehand(
  artifactRoot: string,
  browserPage: Page,
  cdp: CDPSession,
  lifetime: AbortSignal,
  observing: boolean,
) {
  const require = NodeModule.createRequire(import.meta.url);
  const locate = (name: string) => {
    const manifest = NodeModule.findPackageJSON(name, import.meta.url);
    if (!manifest) throw new Error(`The ${name} package is unavailable.`);
    return NodePath.dirname(manifest);
  };
  // The single-executable CLI loads file-backed packages through createRequire.
  const sdkRoot = locate("@browserbasehq/stagehand");
  const sdk = require(
    NodePath.join(sdkRoot, "dist/index.mjs"),
  ) as typeof import("@browserbasehq/stagehand");
  const facade = require(
    NodePath.join(locate("stagehand-middleware"), "dist/index.mjs"),
  ) as typeof import("stagehand-middleware");
  const sdkExtension = await NodeFSP.realpath(NodePath.join(sdkRoot, "dist/extension"));
  const chromeExtension = process.versions.electron
    ? await NodeFSP.realpath(sdkExtension.replace(/\.asar([\\/])/g, ".asar.unpacked$1"))
    : sdkExtension;
  lifetime.throwIfAborted();
  const lease = await leaseStagehandTab(browserPage.context(), cdp, {
    sdkExtension,
    chromeExtension,
    observing,
    signal: lifetime,
  });
  let browser: Awaited<ReturnType<typeof sdk.localBrowser.connect>> | undefined;
  let stagehand: Awaited<ReturnType<typeof sdk.Stagehand.create>> | undefined;
  const snapshots = actionSnapshotsFor(browserPage);
  const { documents } = snapshots;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      const closeSdk = async () => {
        try {
          await stagehand?.close();
        } finally {
          await browser?.disconnect();
        }
      };
      try {
        await allowCloseGrace(closeSdk());
      } finally {
        lifetime.removeEventListener("abort", revoke);
        // Closing the lease terminates its sockets before waiting for Chrome to detach sessions.
        await allowCloseGrace(lease.close());
      }
    })());
  const revoke = () => {
    lease.revoke();
    // An initialized worker needs the SDK socket to reset before the next lease.
    void (stagehand ? close() : lease.close()).catch(() => undefined);
  };
  lifetime.addEventListener("abort", revoke, { once: true });
  try {
    lifetime.throwIfAborted();
    browser = await sdk.localBrowser.connect({
      cdpUrl: lease.url,
      extensionCdpUrl: lease.workerUrl,
    });
    stagehand = await sdk.Stagehand.create({ browser, logging: { level: "off" } });
    const scoped = browser.context;
    // The facade otherwise follows Chrome's focused page and may create a replacement.
    const activePage = async () => {
      const page = (await scoped.pages()).find((candidate) => candidate.pageId === lease.targetId);
      if (!page) throw new Error("The Stagehand preview tab is gone.");
      return page;
    };
    scoped.activePage = activePage;
    const tools = new facade.StagehandFacadeTools(stagehand, {
      keeperPage: false,
      artifactRoot,
      onCloseRequested: async () => {
        throw new Error("Use browser_run close:true to close the T3 tab.");
      },
    });
    lifetime.throwIfAborted();
    return {
      close,
      get lost() {
        return tools.sessionLoss !== undefined;
      },
      duringRun: lease.duringRun,
      run: (code: string) => tools.run(code),
      actions: async (actions: readonly StagehandBrowserAction[], signal: AbortSignal) =>
        runSnapshotActions(
          browserPage,
          cdp,
          await activePage(),
          snapshots.current,
          actions,
          signal,
        ),
      snapshot: async (includeIframes: boolean, signal: AbortSignal) => {
        snapshots.current = undefined;
        const page = await activePage();
        const url = await page.url();
        const capturedDocuments = new Map(
          browserPage.frames().map((frame) => [frame, documents.get(frame)]),
        );
        const { xpathMap, formattedTree } = await page.snapshot({ includeIframes, timeout: 0 });
        signal.throwIfAborted();
        snapshots.current = {
          url,
          xpathMap,
          hasOriginalDocument: (frame) =>
            capturedDocuments.has(frame) && capturedDocuments.get(frame) === documents.get(frame),
        };
        return formattedTree;
      },
      screenshot: async (fullPage: boolean) => {
        if (!observing) return tools.screenshot({ type: "png", fullPage });
        // The facade injects styles to hide the caret. Capture the viewer's page unchanged.
        const { data } = await cdp.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: fullPage,
        });
        return { data, mimeType: "image/png" };
      },
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
