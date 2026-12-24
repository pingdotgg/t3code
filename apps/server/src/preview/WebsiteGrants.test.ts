// oxlint-disable effecttsgo/node-builtin-import -- Tests a temporary profile and filesystem revocation with Playwright.
import type { PreviewAutomationRequest } from "@t3tools/contracts/previewAutomation";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { chromium, type APIResponse, type BrowserContext } from "playwright-core";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { WebsiteGrants } from "./WebsiteGrants.ts";

const threadId = ThreadId.make("thread");
const thread = liveThreadShell(threadId);
const url = "https://portal.example.test/report";
const config = { allow: "snapshot", projectId: thread.projectId, account: "work", url };
const open = {
  operation: "open",
  input: { profileId: "site:portal" },
  requestId: "1",
  threadId,
  agentSessionId: "session",
  timeoutMs: 10_000,
} satisfies PreviewAutomationRequest;

const setup = async (
  launch: (directory: string) => Promise<BrowserContext> = async () => {
    throw Error("Unexpected browser launch");
  },
) => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t4-website-"));
  const file = NodePath.join(directory, "portal", "grant.json");
  const profileKey = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([config.projectId, config.account, new URL(url).origin]))
    .digest("hex");
  const profile = NodePath.join(directory, "portal", profileKey);
  const caller = vi.fn(async () => thread);
  const grants = new WebsiteGrants({ directory, thread: caller, launch });
  onTestFinished(async () => {
    await grants.close();
    // Chromium can still be writing its profile when a cancelled capture returns.
    await NodeFSP.rm(directory, { force: true, recursive: true, maxRetries: 10 });
  });
  await NodeFSP.mkdir(profile, { recursive: true });
  await NodeFSP.writeFile(file, JSON.stringify(config));
  const select = async () => {
    const status = await grants.run(open);
    if (!("tabId" in status) || typeof status.tabId !== "string") throw Error("Missing handle");
    return {
      ...open,
      operation: "snapshot" as const,
      input: { pixelsRequired: false },
      tabId: PreviewTabId.make(status.tabId),
    };
  };
  return { grants, select, file, caller, profile };
};

it("reserves only the dedicated site handles and prevents cross-session reads and control", async () => {
  const { grants, select } = await setup();
  expect(grants.handles({ ...open, input: { profileId: "work" } })).toBe(false);
  expect(grants.handles(open)).toBe(true);
  const request = await select();
  expect(grants.handles(request)).toBe(true);
  const status = { ...request, operation: "status" as const };
  await expect(grants.run(status)).resolves.toMatchObject({ tabId: request.tabId, url: null });
  await expect(grants.run({ ...status, agentSessionId: "other" })).rejects.toThrow("unavailable");
  await expect(grants.run({ ...status, threadId: ThreadId.make("other") })).rejects.toThrow(
    "unavailable",
  );
  await expect(grants.run({ ...status, operation: "evaluate" })).rejects.toThrow("unavailable");
  await expect(grants.run({ ...status, operation: "navigate" })).rejects.toThrow("unavailable");
  await grants.run({ ...status, operation: "close" });
  await expect(grants.run(status)).rejects.toThrow("unavailable");
});

it("rejects missing, changed, invalid, cross-project and delegated grants", async () => {
  const { grants, select, file, caller } = await setup();
  const status = { ...(await select()), operation: "status" as const };
  await expect(grants.run({ ...open, agentSessionId: "" })).rejects.toThrow("unavailable");
  await expect(
    grants.run({ ...open, input: { ...open.input, url: "https://other.example.test/" } }),
  ).rejects.toThrow("unavailable");
  await expect(grants.run({ ...open, input: { profileId: "site:../portal" } })).rejects.toThrow(
    "unavailable",
  );
  caller.mockResolvedValueOnce({
    ...thread,
    delegatedFrom: {
      environmentId: EnvironmentId.make("linked"),
      threadId: ThreadId.make("remote"),
      title: "Remote",
    },
  });
  await expect(grants.run(open)).rejects.toThrow("unavailable");
  caller.mockResolvedValueOnce({ ...thread, activeRunId: null });
  await expect(grants.run(status)).rejects.toThrow("unavailable");
  caller.mockResolvedValueOnce({
    ...thread,
    lineage: { ...thread.lineage, parentThreadId: ThreadId.make("parent") },
  });
  await expect(grants.run(open)).rejects.toThrow("unavailable");
  await NodeFSP.writeFile(
    file,
    JSON.stringify({ ...config, url: "https://portal.example.test/new" }),
  );
  await expect(grants.run(status)).rejects.toThrow("unavailable");
  await NodeFSP.writeFile(file, JSON.stringify({ ...config, projectId: "other" }));
  await expect(grants.run(open)).rejects.toThrow("unavailable");
  await NodeFSP.writeFile(file, JSON.stringify({ ...config, account: "personal" }));
  await expect(grants.run(open)).rejects.toThrow("unavailable");
  await NodeFSP.writeFile(file, JSON.stringify({ ...config, url: "http://portal.example.test/" }));
  await expect(grants.run(open)).rejects.toThrow("unavailable");
  await NodeFSP.unlink(file);
  await expect(grants.run(open)).rejects.toThrow("unavailable");
});

const withPage = async (fetch: (url: string) => Promise<APIResponse>) => {
  const setupResult = await setup(async (directory) => {
    expect(directory).toBe(setupResult.profile);
    const context = await chromium.launchPersistentContext(directory, {
      headless: true,
      javaScriptEnabled: false,
      offline: true,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    await context.addCookies([{ name: "session", value: "owner-private", url }]);
    vi.spyOn(context.request, "get").mockImplementation(async (requested, options) => {
      expect(options?.maxRedirects).toBe(0);
      expect(options?.headers).toBeUndefined();
      return fetch(requested);
    });
    return context;
  });
  return setupResult;
};

const response = (status: number) =>
  ({
    status: () => status,
    dispose: async () => {},
    url: () => url,
    headers: () => ({ "content-type": "text/html" }),
    body: async () =>
      Buffer.from(
        '<title>Report</title><p>Private report</p><script>document.body.innerText = "changed"</script><iframe src="https://other.example.test/"></iframe>',
      ),
  }) as unknown as APIResponse;

it("renders just the approved document in offline Chromium and refuses redirects", async () => {
  const fetch = vi.fn(async (requested: string) => {
    expect(requested).toBe(url);
    return response(200);
  });
  const { grants, select } = await withPage(fetch);
  const request = await select();
  await expect(grants.run(request)).resolves.toMatchObject({
    url,
    title: "Report",
    visibleText: "Private report",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(response(302));
  await expect(grants.run(request)).rejects.toThrow("unavailable");
});

it.each(["snapshot", "read"])("interrupts an in-flight %s capture on revocation", async (allow) => {
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<APIResponse>();
  const { grants, select, file } = await withPage(async () => {
    started.resolve();
    return done.promise;
  });
  await NodeFSP.writeFile(file, JSON.stringify({ ...config, allow }));
  const request = await select();
  const rejected = expect(grants.run(request)).rejects.toThrow("unavailable");
  await started.promise;
  await NodeFSP.unlink(file);
  try {
    await rejected;
  } finally {
    done.resolve(response(200));
  }
  await expect(grants.run(request)).rejects.toThrow("unavailable");
});

const pageResponse = (requested: string, content: string, type = "text/html") =>
  ({
    ...response(200),
    url: () => requested,
    headers: () => ({ "content-type": type }),
    body: async () => Buffer.from(content),
  }) as APIResponse;

it("refuses redirect and attachment responses before a script can see them", async () => {
  const fetch = vi.fn(async () => response(302));
  const { grants, file, select } = await withPage(fetch);
  await NodeFSP.writeFile(file, JSON.stringify({ ...config, allow: "read" }));
  const request = await select();
  await expect(grants.run(request)).rejects.toThrow("unavailable");
  const attachment = response(200);
  attachment.headers = () => ({ "content-type": "text/html", "content-disposition": "attachment" });
  fetch.mockResolvedValueOnce(attachment);
  await expect(grants.run(request)).rejects.toThrow("unavailable");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("renders scripts in a disposable context and brokers only same-origin GETs", async () => {
  const requests: string[] = [];
  const { grants, file, select } = await withPage(async (requested) => {
    requests.push(requested);
    if (requested.endsWith("/data")) return pageResponse(requested, "approved", "text/plain");
    if (requested.endsWith("/script.js"))
      return pageResponse(
        requested,
        `
      const text = document.querySelector("p");
      text.textContent = [document.cookie || "isolated", localStorage.getItem("state") || "fresh"].join(" ");
      localStorage.setItem("state", "leaked");
      fetch("/data").then(r => r.text()).then(data => text.textContent += " " + data);
      fetch("/change", {method: "POST", body: "blocked"}).catch(() => {});
      fetch("https://other.portal.example.test/blocked").catch(() => {});
      fetch("https://portal.example.test:9000/blocked").catch(() => {});
      window.open("https://portal.example.test/popup");
      if (typeof Worker !== "undefined") new Worker("/worker.js");
    `,
        "text/javascript",
      );
    return pageResponse(
      requested,
      `<p></p><script src="/script.js"></script><iframe src="/frame"></iframe>`,
    );
  });
  await NodeFSP.writeFile(file, JSON.stringify({ ...config, allow: "read" }));
  const request = await select();
  await expect(grants.run(request)).resolves.toMatchObject({
    visibleText: "isolated fresh approved",
  });
  await expect(grants.run(request)).resolves.toMatchObject({
    visibleText: "isolated fresh approved",
  });
  const resources = [
    url,
    "https://portal.example.test/script.js",
    "https://portal.example.test/data",
  ];
  expect(requests).toEqual([...resources, ...resources]);
});

it("follows current same-origin links without dispatching clicks or submitting forms", async () => {
  const requests: string[] = [];
  const { grants, file, select } = await withPage(async (requested) => {
    requests.push(requested);
    return pageResponse(
      requested,
      `
      <a href="/second?tab=work" onclick="fetch('/unsafe')">Next</a>
      <a href="https://other.example.test/">Outside</a>
      <a href="/download" download>Download</a>
      <a href="/new" target="_blank">Popup</a>
      <button>Write</button>`,
    );
  });
  await NodeFSP.writeFile(file, JSON.stringify({ ...config, allow: "read" }));
  const request = await select();
  const result = await grants.run(request);
  if (!("accessibilityTree" in result)) throw Error("Missing tree");
  const tree = String(result.accessibilityTree);
  const click = (name: string) => {
    const ref = new RegExp('"' + name + '" \\[ref=([^\\]]+)\\]').exec(tree)?.[1];
    expect(ref).toBeTruthy();
    return grants.run({ ...request, operation: "click", input: { locator: "aria-ref=" + ref } });
  };
  await expect(click("Outside")).rejects.toThrow("unavailable");
  await expect(click("Download")).rejects.toThrow("unavailable");
  await expect(click("Popup")).rejects.toThrow("unavailable");
  await expect(click("Write")).rejects.toThrow("unavailable");
  await expect(click("Next")).resolves.toMatchObject({
    url: "https://portal.example.test/second?tab=work",
  });
  await expect(click("Next")).rejects.toThrow("unavailable");
  await grants.run(request);
  expect(requests).toEqual([url, "https://portal.example.test/second?tab=work"]);
  const navigate = (next: string) =>
    grants.run({ ...request, operation: "navigate", input: { url: next } });
  await expect(navigate("https://other.portal.example.test/")).rejects.toThrow("unavailable");
  await expect(navigate("https://portal.example.test:8000/")).rejects.toThrow("unavailable");
  await expect(navigate("http://portal.example.test/")).rejects.toThrow("unavailable");
  await expect(navigate("https://user@portal.example.test/")).rejects.toThrow("unavailable");
  await expect(navigate(url)).resolves.toMatchObject({ url });
  await NodeFSP.writeFile(file, JSON.stringify(config));
  await expect(grants.run(request)).rejects.toThrow("unavailable");
});
