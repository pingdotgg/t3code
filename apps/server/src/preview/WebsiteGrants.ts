// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Playwright callbacks own the file watcher for the lifetime of a capture.
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type {
  PreviewAutomationClickInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationRequest,
  PreviewAutomationSnapshotInput,
  PreviewAutomationStatus,
} from "@t3tools/contracts/previewAutomation";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { BrowserContext, Page } from "playwright-core";

import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import * as WebsiteForms from "./WebsiteForms.ts";

const decodeGrant = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      allow: Schema.Literals(["snapshot", "read", "supervised"]),
      hosted: Schema.optional(Schema.Literal(true)),
      projectId: Schema.NonEmptyString,
      account: Schema.NonEmptyString,
      url: Schema.String,
    }),
  ),
  { onExcessProperty: "error" },
);

const denied = () =>
  new ServerBrowserPage.ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message:
      "This website action is unavailable. Check the project grant, signed-in profile and approved page.",
  });

interface Site {
  readonly projectId: string;
  readonly account: string;
  readonly alias: string;
  readonly revision: string;
  readonly tabId: PreviewTabId;
  readonly url: string;
  readonly profile: string;
  readonly allow: "snapshot" | "read" | "supervised";
}
interface Selection extends Site {
  readonly agent: string;
  readonly threadId: ThreadId;
  readonly runId: string;
  links: ReadonlyMap<string, string>;
}

interface Draft {
  readonly page: Page;
  readonly controller: AbortController;
  readonly release: () => Promise<void>;
  readonly touch: () => void;
}

interface Options {
  readonly review?: (preview: string, signal: AbortSignal) => Promise<boolean>;
  readonly directory: string;
  readonly thread: (id: ThreadId) => Promise<OrchestrationV2ThreadShell | null>;
  readonly launch: (directory: string) => Promise<BrowserContext>;
}

const status = (tab: Selection): PreviewAutomationStatus => ({
  available: true,
  visible: false,
  tabId: tab.tabId,
  // Keep selections out of the environment's saved login picker.
  url: null,
  title: null,
  loading: false,
});

const resourceTypes = new Set(["script", "stylesheet", "image", "font", "xhr", "fetch"]);
const readPolicy = [
  "default-src 'none'",
  "sandbox allow-scripts allow-same-origin",
  "base-uri 'none'",
  "form-action 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "connect-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "style-src 'self' 'unsafe-inline'",
].join("; ");

const approvedUrl = (tab: Site, raw: string) => {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.origin !== new URL(tab.url).origin ||
    url.username ||
    url.password ||
    url.href.includes("#") ||
    url.href.length > 4096
  )
    throw denied();
  return url.href;
};

const navigationUrl = (tab: Selection, request: PreviewAutomationRequest) => {
  if (request.operation === "navigate") {
    const { url, target } = request.input as PreviewAutomationNavigateInput;
    return approvedUrl(tab, url ?? (target?.kind === "url" ? target.url : ""));
  }
  const click = request.input as PreviewAutomationClickInput;
  if ((click.button ?? "left") !== "left" || (click.clickCount ?? 1) !== 1) throw denied();
  const link = tab.links.get(click.locator ?? click.selector ?? "");
  if (!link) throw denied();
  return approvedUrl(tab, new URL(link, tab.url).href);
};

// These handles never enter the normal tab registry. Even a read-only viewer or a
// second agent in the same thread would otherwise be able to observe the account.
export class WebsiteGrants {
  private readonly tabs = new Map<string, Selection>();
  private readonly drafts = new Map<string, Draft>();
  private readonly active = new Map<string, AbortController>();

  private readonly options: Options;
  private closed = false;

  constructor(options: Options) {
    this.options = options;
  }

  private async read(alias: string) {
    if (this.closed || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(alias)) throw denied();
    const directory = NodePath.join(this.options.directory, alias);
    const path = NodePath.join(directory, "grant.json");
    const file = await NodeFSP.open(path, "r");
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.size > 8192n) throw denied();
      const contents = await file.readFile("utf8");
      const grant = decodeGrant(contents);
      const url = new URL(grant.url);
      if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search)
        throw denied();
      if (grant.allow === "supervised" && grant.hosted) throw denied();
      const key = NodeCrypto.createHash("sha256")
        .update(JSON.stringify([grant.projectId, grant.account, url.origin]))
        .digest("hex");
      const profile = NodePath.join(directory, key);
      if (!(await NodeFSP.lstat(profile)).isDirectory()) throw denied();
      const revision = NodeCrypto.createHash("sha256")
        .update(contents)
        .update(`:${stat.dev}:${stat.ino}:${stat.ctimeNs}`)
        .digest("hex");
      return { ...grant, revision, profile, url: url.href };
    } finally {
      await file.close();
    }
  }

  private async permitted(alias: string, threadId: ThreadId) {
    const grant = await this.read(alias);
    const thread = await this.options.thread(threadId);
    if (
      !thread ||
      thread.id !== threadId ||
      thread.projectId !== grant.projectId ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.activeRunId === null ||
      thread.linkOrigin ||
      thread.delegatedFrom ||
      thread.lineage.parentThreadId !== null
    )
      throw denied();
    return { ...grant, runId: thread.activeRunId };
  }

  private async check(tab: Site | Selection) {
    if ("threadId" in tab) {
      const current = await this.permitted(tab.alias, tab.threadId);
      if (
        this.tabs.get(tab.tabId) !== tab ||
        current.revision !== tab.revision ||
        current.runId !== tab.runId
      )
        throw denied();
    } else {
      const current = await this.read(tab.alias);
      if (
        !current.hosted ||
        current.projectId !== tab.projectId ||
        current.revision !== tab.revision
      )
        throw denied();
    }
  }

  async readHostedSite({
    projectId,
    alias,
    signal,
  }: {
    projectId: string;
    alias: string;
    signal: AbortSignal;
  }) {
    try {
      signal.throwIfAborted();
      const grant = await this.read(alias);
      if (
        !grant.hosted ||
        grant.projectId !== projectId ||
        this.active.size + this.drafts.size >= 2
      )
        throw denied();
      const site: Site = {
        ...grant,
        alias,
        tabId: PreviewTabId.make("site:" + NodeCrypto.randomUUID()),
      };
      const snapshot = await this.capture(
        site,
        { pixelsRequired: false },
        AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      );
      const text = snapshot.visibleText?.trim().slice(0, 12_000);
      if (!text) throw denied();
      return {
        text,
        valid: async () => {
          try {
            await this.check(site);
            return !signal.aborted;
          } catch {
            return false;
          }
        },
      };
    } catch {
      throw denied();
    }
  }

  handles(request: PreviewAutomationRequest) {
    const open =
      request.operation === "open" ? (request.input as PreviewAutomationOpenInput) : undefined;
    return (
      open?.profileId?.startsWith("site:") === true ||
      (request.tabId?.startsWith("site:") === true && open?.reuseExistingTab !== false)
    );
  }

  async run(request: PreviewAutomationRequest, interrupt?: AbortSignal) {
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const signal = interrupt ? AbortSignal.any([timeout, interrupt]) : timeout;
    try {
      const agent = request.agentSessionId;
      if (!agent) throw denied();
      if (request.operation === "open") {
        const open = request.input as PreviewAutomationOpenInput;
        if (request.tabIdExplicit || !open.profileId?.startsWith("site:")) throw denied();
        const alias = open.profileId.slice(5);
        const grant = await this.permitted(alias, request.threadId);
        if (open.url !== undefined && open.url !== grant.url) throw denied();
        const tabId = PreviewTabId.make(`site:${NodeCrypto.randomUUID()}`);
        const tab: Selection = {
          ...grant,
          alias,
          agent,
          threadId: request.threadId,
          tabId,
          links: new Map(),
        };
        if (this.tabs.size >= 64) {
          const oldest = this.tabs.keys().next().value!;
          this.tabs.delete(oldest);
          this.active.get(oldest)?.abort();
          this.drafts.get(oldest)?.controller.abort();
        }
        this.tabs.set(tabId, tab);
        return status(tab);
      }
      const tab = this.tabs.get(request.tabId ?? "");
      if (!tab || tab.agent !== agent || tab.threadId !== request.threadId) throw denied();
      if (request.operation === "close") {
        this.tabs.delete(tab.tabId);
        const draft = this.drafts.get(tab.tabId);
        this.active.get(tab.tabId)?.abort();
        await draft?.release();
        return {};
      }
      await this.check(tab);
      if (request.operation === "status") return status(tab);
      signal.throwIfAborted();
      if (this.active.has(tab.tabId)) throw denied();
      const draft = this.drafts.get(tab.tabId);
      const click = request.input as PreviewAutomationClickInput;
      if (
        tab.allow !== "snapshot" &&
        (request.operation === "navigate" ||
          (request.operation === "click" && tab.links.has(click.locator ?? click.selector ?? "")))
      ) {
        const url = navigationUrl(tab, request);
        this.tabs.set(tab.tabId, { ...tab, url, links: new Map() });
        await draft?.release();
        return { ...status(tab), url };
      }
      if (draft) return await this.edit(tab, draft, request, signal);
      if (request.operation !== "snapshot" || this.active.size + this.drafts.size >= 2)
        throw denied();
      tab.links = new Map();
      return await this.capture(tab, request.input as PreviewAutomationSnapshotInput, signal);
    } catch {
      // Never expose browser diagnostics, file paths or the contents of another project's grant.
      throw denied();
    }
  }

  private async edit(
    tab: Selection,
    draft: Draft,
    request: PreviewAutomationRequest,
    deadline: AbortSignal,
  ) {
    if (tab.allow !== "supervised") throw denied();
    const { page, controller, release } = draft;
    const signal = AbortSignal.any([deadline, controller.signal]);
    this.active.set(tab.tabId, controller);
    deadline.addEventListener("abort", release, { once: true });
    draft.touch();
    try {
      signal.throwIfAborted();
      if (page.url() !== tab.url) throw denied();
      if (request.operation === "snapshot") {
        const result = await this.snapshot(page, request.input as PreviewAutomationSnapshotInput);
        tab.links = await ServerBrowserPage.snapshotLinks(
          page,
          typeof result.accessibilityTree === "string" ? result.accessibilityTree : "",
        );
        await this.check(tab);
        signal.throwIfAborted();
        return result;
      }
      const result = await WebsiteForms.stage(page, request);
      signal.throwIfAborted();
      if (!("submission" in result) || !result.submission) return result;
      const { method, action, data } = result.submission;
      const url = new URL(action, tab.url);
      if (method === "GET") url.search = data;
      const destination = approvedUrl(tab, url.href);
      const preview = WebsiteForms.reviewText(tab, method, destination, data);
      try {
        await this.check(tab);
        signal.throwIfAborted();
        if ((await this.options.review?.(preview, signal)) !== true) throw denied();
        await this.check(tab);
        signal.throwIfAborted();
        const response = await page.context().request.fetch(destination, {
          method,
          maxRedirects: 0,
          maxRetries: 0,
          timeout: request.timeoutMs,
          ...(method === "POST"
            ? {
                data,
                headers: {
                  "content-type": "application/x-www-form-urlencoded",
                  origin: url.origin,
                },
              }
            : {}),
        });
        const status = response.status();
        await response.dispose();
        if (status < 200 || status >= 400) throw denied();
        return {};
      } finally {
        await release();
      }
    } finally {
      deadline.removeEventListener("abort", release);
      this.active.delete(tab.tabId);
    }
  }

  private async snapshot(page: Page, input: PreviewAutomationSnapshotInput) {
    const capture =
      input.pixelsRequired === false
        ? ServerBrowserPage.snapshotMetadata
        : ServerBrowserPage.snapshot;
    const cdp = await page.context().newCDPSession(page);
    try {
      return await capture({
        page,
        cdp,
        renderScale: 2,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      });
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  private async capture(
    tab: Site | Selection,
    input: PreviewAutomationSnapshotInput,
    deadline: AbortSignal,
  ) {
    const controller = new AbortController();
    const watcher = NodeFS.watch(
      NodePath.join(this.options.directory, tab.alias),
      (_event, file) => {
        if (!file || file === "grant.json") controller.abort();
      },
    );
    watcher.on("error", () => controller.abort());
    this.active.set(tab.tabId, controller);
    let context: BrowserContext | undefined;
    let reader: BrowserContext | undefined;
    const signal = AbortSignal.any([controller.signal, deadline]);
    const stop = () => {
      void reader?.close().catch(() => {});
      void context?.close().catch(() => {});
    };
    signal.addEventListener("abort", stop, { once: true });
    let retained = false;
    try {
      await this.check(tab);
      signal.throwIfAborted();
      context = await this.options.launch(tab.profile);
      signal.throwIfAborted();
      const signedIn = context;
      if (tab.allow === "read") {
        // Scripts run in a disposable offline context. Only the host sends requests with
        // the dedicated profile's cookies. No page-supplied headers reach the host.
        const browser = signedIn.browser();
        if (!browser) throw denied();
        reader = await browser.newContext({
          offline: true,
          serviceWorkers: "block",
          acceptDownloads: false,
          viewport: { width: 1280, height: 800 },
          deviceScaleFactor: 2,
        });
        await reader.routeWebSocket("**/*", (socket) => socket.close());
        await reader.addInitScript(() => {
          for (const name of [
            "RTCPeerConnection",
            "webkitRTCPeerConnection",
            "WebTransport",
            "Worker",
            "SharedWorker",
          ]) {
            Object.defineProperty(globalThis, name, { value: undefined, configurable: false });
          }
          Object.defineProperty(globalThis, "open", { value: () => null, configurable: false });
        });
      }
      const renderer = reader ?? signedIn;
      const page = await renderer.newPage();
      renderer.on("page", (popup) => {
        void popup.close().catch(() => {});
      });
      page.on("download", (download) => {
        void download.cancel().catch(() => {});
      });
      let requested = false;
      let remaining = 128;
      let remainingBytes = 32 * 1024 * 1024;
      await renderer.route("**/*", async (route) => {
        try {
          const target = route.request();
          const document = target.isNavigationRequest();
          const url = approvedUrl(tab, target.url());
          if (
            target.frame() !== page.mainFrame() ||
            target.method() !== "GET" ||
            target.redirectedFrom() ||
            --remaining < 0
          )
            throw denied();
          if (document) {
            if (requested || url !== tab.url) throw denied();
            requested = true;
          } else if (
            !requested ||
            tab.allow !== "read" ||
            !resourceTypes.has(target.resourceType())
          ) {
            throw denied();
          }
          signal.throwIfAborted();
          await this.check(tab);
          signal.throwIfAborted();
          // Following a redirect here would bypass the browser's request guard.
          const response = await signedIn.request.get(url, {
            maxRedirects: 0,
            timeout: 15_000,
          });
          try {
            const headers = response.headers();
            const type = headers["content-type"] ?? "";
            if (
              response.status() !== 200 ||
              response.url() !== url ||
              (document && !/^text\/html(?:;|$)/i.test(type)) ||
              (headers["content-disposition"] &&
                !/^inline(?:;|$)/i.test(headers["content-disposition"]))
            )
              throw denied();
            const policy =
              tab.allow === "read"
                ? readPolicy
                : "default-src 'none'; form-action 'none'; base-uri 'none'; sandbox";
            const body = await response.body();
            remainingBytes -= body.length;
            if (remainingBytes < 0) throw denied();
            signal.throwIfAborted();
            await route.fulfill({
              status: 200,
              headers: {
                "content-type": type,
                "content-security-policy": [policy, headers["content-security-policy"]]
                  .filter(Boolean)
                  .join(", "),
                "x-content-type-options": "nosniff",
              },
              body,
            });
          } finally {
            await response.dispose();
          }
        } catch {
          await route.abort().catch(() => {});
        }
      });
      const response = await page.goto(tab.url, {
        timeout: 15_000,
        waitUntil: tab.allow === "read" ? "networkidle" : "load",
      });
      if (!requested || response?.status() !== 200 || page.url() !== tab.url) throw denied();
      const result = await this.snapshot(page, input);
      if (result.url !== tab.url || page.url() !== tab.url) throw denied();
      if ("threadId" in tab && tab.allow !== "snapshot")
        tab.links = await ServerBrowserPage.snapshotLinks(
          page,
          typeof result.accessibilityTree === "string" ? result.accessibilityTree : "",
        );
      if (tab.allow === "supervised" && "threadId" in tab && (await page.locator("form").count())) {
        await this.check(tab);
        signal.throwIfAborted();
        // Never let the owner review a moving target. Keep only the inert document
        // for the current turn and discard it after two minutes of inactivity.
        await signedIn.route("**/*", (route) => route.abort());
        signal.throwIfAborted();
        let timer: ReturnType<typeof setTimeout>;
        const touch = () => {
          clearTimeout(timer);
          timer = setTimeout(() => controller.abort(), 120_000);
          timer.unref();
        };
        let closing: Promise<void> | undefined;
        const release = () => {
          if (closing) return closing;
          clearTimeout(timer);
          watcher.close();
          this.drafts.delete(tab.tabId);
          tab.links = new Map();
          controller.signal.removeEventListener("abort", release);
          controller.abort();
          closing = signedIn.close().catch(() => {});
          return closing;
        };
        this.drafts.set(tab.tabId, { page, controller, release, touch });
        controller.signal.addEventListener("abort", release, { once: true });
        touch();
        retained = true;
      } else {
        await reader?.close();
        reader = undefined;
        await context.close();
        context = undefined;
        await this.check(tab);
        signal.throwIfAborted();
      }
      return result;
    } finally {
      signal.removeEventListener("abort", stop);
      this.active.delete(tab.tabId);
      if (!retained) {
        watcher.close();
        await reader?.close().catch(() => {});
        await context?.close().catch(() => {});
      }
    }
  }

  endTurn(threadId: ThreadId) {
    for (const [id, tab] of this.tabs) {
      if (tab.threadId !== threadId) continue;
      this.tabs.delete(id);
      this.active.get(id)?.abort();
      this.drafts.get(id)?.controller.abort();
    }
  }

  async close() {
    this.closed = true;
    this.tabs.clear();
    const closing = Array.from(this.drafts.values(), (draft) => draft.release());
    for (const controller of this.active.values()) controller.abort();
    await Promise.all(closing);
  }
}
