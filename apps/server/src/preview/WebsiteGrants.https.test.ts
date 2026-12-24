// oxlint-disable effecttsgo/node-builtin-import -- A loopback TLS server and persistent Chromium profile exercise real cookie reuse.
import type { PreviewAutomationRequest } from "@t3tools/contracts/previewAutomation";
import { PreviewTabId } from "@t3tools/contracts/preview";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vite-plus/test";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { ServerBrowserContexts } from "./ServerBrowserContexts.ts";
import { WebsiteGrants } from "./WebsiteGrants.ts";

const supplier = async () => {
  const requests: string[] = [];
  const writes: string[] = [];
  const cookie = "supplier=" + NodeCrypto.randomUUID();
  const server = NodeHttps.createServer(
    {
      key: await NodeFSP.readFile(new URL("../peer/fixtures/localhost-key.pem", import.meta.url)),
      cert: await NodeFSP.readFile(new URL("../peer/fixtures/localhost-cert.pem", import.meta.url)),
    },
    (request, response) => {
      if (request.url === "/favicon.ico") return response.writeHead(404).end();
      requests.push(`${request.method} ${request.url}`);
      if (request.url === "/sign-in" && requests.length === 1) {
        return response
          .writeHead(200, {
            "content-type": "text/html",
            "set-cookie": cookie + "; Secure; HttpOnly; SameSite=Strict; Max-Age=3600; Path=/",
          })
          .end("<p>Signed in</p>");
      }
      if (request.headers.cookie !== cookie) return response.writeHead(401).end();
      if (request.url === "/edit") {
        return response.writeHead(200, { "content-type": "text/html" }).end(`
          <form action="/save" method="post">
            <input type="hidden" name="token" value="hidden-code">
            <input aria-label="Order" name="order" required>
            <select aria-label="Item" name="item"><option value="1">One</option><option value="2">Two</option></select>
            <label><input type="checkbox" name="confirm">Confirm</label>
            <button formaction="https://example.invalid/save">Outside</button>
            <button name="save" value="yes">Save</button>
          </form>
          <form method="post" action="/login"><input type="password" name="secret"><button>Login</button></form>
          <script>fetch("/unsafe", { method:"POST" })</script>
        `);
      }
      if (request.url === "/save" && request.method === "POST") {
        let data = "";
        request.on("data", (part) => {
          data += part;
        });
        request.on("end", () => {
          writes.push(data);
          response.writeHead(303, { location: "/redirect" }).end();
        });
        return;
      }
      if (request.url === "/orders") {
        return response
          .writeHead(200, { "content-type": "text/html" })
          .end(
            '<p>Loading</p><script>fetch("/order").then(r => r.text()).then(text => document.querySelector("p").textContent = text)</script>',
          );
      }
      if (request.url === "/order") {
        return response.writeHead(200, { "content-type": "text/plain" }).end("Order 42 is ready");
      }
      return response.writeHead(404).end();
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing supplier port");
  return {
    origin: `https://127.0.0.1:${address.port}`,
    requests,
    writes,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await server[Symbol.asyncDispose]();
    },
  };
};

const first = ThreadId.make("buyer");
const second = ThreadId.make("planner");
const outside = ThreadId.make("unrelated-project");
const projectId = liveThreadShell(first).projectId;

const host = (
  directory: string,
  version: string,
  review?: (text: string, signal: AbortSignal) => Promise<boolean>,
) => {
  const contexts = new ServerBrowserContexts({
    profilesDir: NodePath.join(directory, "ordinary-profiles"),
    chrome: { version, platform: "linux" },
    env: { ...process.env, T3CODE_SERVER_BROWSER_SANDBOX: "0" },
    executable: async () => chromium.executablePath(),
  });
  const grants = new WebsiteGrants({
    directory,
    ...(review ? { review } : {}),
    thread: async (id) => ({
      ...liveThreadShell(id),
      projectId: id === outside ? ProjectId.make("other-project") : projectId,
    }),
    launch: (profile) => contexts.launchWebsiteSnapshot(profile),
  });
  return {
    grants,
    async select(threadId: ThreadId) {
      const request = {
        threadId,
        agentSessionId: "agent-" + threadId,
        requestId: "open-" + threadId,
        operation: "open",
        input: { profileId: "site:supplier" },
        timeoutMs: 15_000,
      } satisfies PreviewAutomationRequest;
      const status = await grants.run(request);
      if (!("tabId" in status) || typeof status.tabId !== "string") throw Error("Missing handle");
      return {
        ...request,
        requestId: "capture-" + threadId,
        operation: "snapshot" as const,
        input: { pixelsRequired: false },
        tabId: PreviewTabId.make(status.tabId),
      };
    },
    async [Symbol.asyncDispose]() {
      await grants.close();
      await contexts.close();
    },
  };
};

const signIn = async (directory: string, site: Awaited<ReturnType<typeof supplier>>) => {
  const account = "buyer";
  const profileKey = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([projectId, account, site.origin]))
    .digest("hex");
  const alias = NodePath.join(directory, "supplier");
  const profile = NodePath.join(alias, profileKey);
  const file = NodePath.join(alias, "grant.json");
  await NodeFSP.mkdir(profile, { recursive: true });
  const owner = await chromium.launchPersistentContext(profile, {
    headless: true,
    ignoreHTTPSErrors: true,
  });
  const version = owner.browser()!.version();
  try {
    const page = await owner.newPage();
    expect((await page.goto(site.origin + "/sign-in"))?.status()).toBe(200);
  } finally {
    await owner.close();
  }
  return { version, profile, file, account };
};
const bundledBrowser = () => {
  // Keep production launch options, using Playwright's installed test binary and
  // trusting the fixture certificate only in these temporary browser contexts.
  const launch = chromium.launchPersistentContext.bind(chromium);
  return vi.spyOn(chromium, "launchPersistentContext").mockImplementation((path, options = {}) => {
    const { executablePath: _installed, ...bundled } = options;
    return launch(path, { ...bundled, ignoreHTTPSErrors: true });
  });
};

it("reuses one owner sign-in across grant host restarts and eligible threads until revocation", async () => {
  await using site = await supplier();
  await using directory = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "t4-supplier-"),
  );
  const { version, profile, file, account } = await signIn(directory.path, site);
  using launches = bundledBrowser();
  const url = site.origin + "/orders";
  await NodeFSP.writeFile(file, JSON.stringify({ projectId, account, url, allow: "read" }));
  const report = { url, visibleText: "Order 42 is ready" };
  {
    await using before = host(directory.path, version);
    const request = await before.select(first);
    await expect(before.grants.run(request)).resolves.toMatchObject(report);
  }
  await using after = host(directory.path, version);
  await expect(after.select(outside)).rejects.toThrow("unavailable");
  const request = await after.select(second);
  await expect(after.grants.run(request)).resolves.toMatchObject(report);
  await NodeFSP.unlink(file);
  await expect(after.grants.run(request)).rejects.toThrow("unavailable");
  await expect(after.select(first)).rejects.toThrow("unavailable");
  expect(launches.mock.calls.map(([path]) => path)).toEqual([profile, profile]);
  expect(site.requests).toEqual([
    "GET /sign-in",
    "GET /orders",
    "GET /order",
    "GET /orders",
    "GET /order",
  ]);
});

it("permits only the approved starting page for Muse and rejects stale text after revoke and regrant", async () => {
  await using site = await supplier();
  await using directory = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "t4-muse-site-"),
  );
  const { version, file, account } = await signIn(directory.path, site);
  using _launches = bundledBrowser();
  await using server = host(directory.path, version);
  const input = { projectId, alias: "supplier", signal: new AbortController().signal };
  const grant = { projectId, account, url: site.origin + "/orders", allow: "read" };
  const save = (config: typeof grant & { hosted?: boolean }) =>
    NodeFSP.writeFile(file, JSON.stringify(config));
  await save(grant);
  await expect(server.grants.readHostedSite(input)).rejects.toThrow("unavailable");
  await save({ ...grant, hosted: true, allow: "supervised" });
  await expect(server.grants.readHostedSite(input)).rejects.toThrow("unavailable");
  await save({ ...grant, hosted: true });
  await expect(
    server.grants.readHostedSite({ ...input, projectId: "someone-else" }),
  ).rejects.toThrow("unavailable");
  const snapshot = await server.grants.readHostedSite(input);
  expect(snapshot.text).toEqual("Order 42 is ready");
  expect(await snapshot.valid()).toBe(true);
  await NodeFSP.unlink(file);
  expect(await snapshot.valid()).toBe(false);
  await save({ ...grant, hosted: true });
  expect(await snapshot.valid()).toBe(false);
  expect(site.requests).toEqual(["GET /sign-in", "GET /orders", "GET /order"]);
});

it("stages offline, sends exactly one reviewed form, and discards declined or revoked drafts", async () => {
  await using site = await supplier();
  await using directory = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "t4-form-"),
  );
  const { version, file, account } = await signIn(directory.path, site);
  using _launches = bundledBrowser();
  await NodeFSP.writeFile(
    file,
    JSON.stringify({ projectId, account, url: site.origin + "/edit", allow: "supervised" }),
  );
  const inspect = vi.fn(async (_text: string, _signal: AbortSignal) => false);
  await using server = host(directory.path, version, inspect);
  const snapshot = await server.select(first);
  const draft = async () => {
    const result = await server.grants.run(snapshot);
    if (!("accessibilityTree" in result)) throw Error("Missing tree");
    expect(JSON.stringify(result)).not.toContain("hidden-code");
    const ref = (label: string) => {
      const line = String(result.accessibilityTree)
        .split("\n")
        .find((line) => line.includes('"' + label + '"'));
      const match = /\[ref=([^\]]+)\]/.exec(line ?? "");
      if (!match) throw Error("Missing field " + label + " in " + result.accessibilityTree);
      return "aria-ref=" + match[1];
    };
    const click = (label: string) =>
      server.grants.run({ ...snapshot, operation: "click", input: { locator: ref(label) } });
    await server.grants.run({
      ...snapshot,
      operation: "type",
      input: { locator: ref("Order"), text: "A & B" },
    });
    await server.grants.run({
      ...snapshot,
      operation: "select",
      input: { locator: ref("Item"), values: ["Two"] },
    });
    await click("Confirm");
    return click;
  };
  const firstDraft = await draft();
  await expect(firstDraft("Outside")).rejects.toThrow("unavailable");
  await expect(firstDraft("Login")).rejects.toThrow("unavailable");
  expect(inspect).not.toHaveBeenCalled();
  await expect(firstDraft("Save")).rejects.toThrow("unavailable");
  expect(site.writes).toEqual([]);
  const preview = inspect.mock.calls[0]![0];
  expect(preview).toContain('POST "' + site.origin + '/save"');
  expect(preview).toContain('"token" = "hidden-code"');
  expect(preview).toContain('"order" = "A & B"');
  expect(preview).toContain('"item" = "2"');
  expect(preview).toContain('"confirm" = "on"');
  expect(preview).toContain('"save" = "yes"');
  inspect.mockResolvedValueOnce(true);
  const secondDraft = await draft();
  await secondDraft("Save");
  await expect(secondDraft("Save")).rejects.toThrow("unavailable");
  expect(site.writes).toEqual(["token=hidden-code&order=A+%26+B&item=2&confirm=on&save=yes"]);
  const last = await draft();
  const pending = Promise.withResolvers<void>();
  inspect.mockImplementationOnce(async (_text, signal) => {
    pending.resolve();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return true;
  });
  const attempt = expect(last("Save")).rejects.toThrow("unavailable");
  await pending.promise;
  await NodeFSP.unlink(file);
  await attempt;
  expect(site.requests).toEqual([
    "GET /sign-in",
    "GET /edit",
    "GET /edit",
    "POST /save",
    "GET /edit",
  ]);
});
