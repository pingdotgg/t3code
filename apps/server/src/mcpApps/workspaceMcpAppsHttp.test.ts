import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it as effectIt } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicyDocument,
  validateManagedServerSettings,
} from "@t3tools/contracts";
import {
  MCP_APP_DOCUMENT_MESSAGE,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MIME_TYPE,
} from "@t3tools/shared/mcpApp";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";
import { describe, expect, it } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceMcpAppsHttp from "./workspaceMcpAppsHttp.ts";
import {
  buildWorkspaceAppsPayload,
  hardenWorkspaceMcpHtml,
  parseWorkspaceMcpResources,
} from "./workspaceMcpAppsHttp.ts";

describe("workspaceMcpAppsHttp", () => {
  it("parses root app and child item MCP resources and ignores non-MCP-App resources", () => {
    const { apps, sidebarItemsBySlug } = parseWorkspaceMcpResources([
      {
        uri: "ui://executor/fastigheter/index.html",
        name: "Fastigheter",
        mimeType: MCP_APP_MIME_TYPE,
      },
      {
        uri: "ui://executor/fastigheter/items/prop_sodra_hamnen",
        name: "Södra Hamnen 11",
        description: "Malmö · 1/6",
        mimeType: MCP_APP_MIME_TYPE,
      },
      {
        uri: "ui://executor/mallar/index.html",
        name: "Mallar",
        mimeType: MCP_APP_MIME_TYPE,
      },
      {
        uri: "file:///ignored.txt",
        name: "Ignored",
        mimeType: "text/plain",
      },
    ]);

    expect(apps).toEqual([
      {
        slug: "fastigheter",
        name: "Fastigheter",
        uri: "ui://executor/fastigheter/index.html",
      },
      {
        slug: "mallar",
        name: "Mallar",
        uri: "ui://executor/mallar/index.html",
      },
    ]);
    expect(sidebarItemsBySlug).toEqual({
      fastigheter: [
        {
          id: "prop_sodra_hamnen",
          label: "Södra Hamnen 11",
          subtitle: "Malmö",
          badge: "1/6",
          uri: "ui://executor/fastigheter/items/prop_sodra_hamnen",
        },
      ],
    });

    const payload = buildWorkspaceAppsPayload({
      fetchedAt: 123,
      connected: true,
      host: "executor.example.test",
      workspaceKey: "w1",
      discoveredSlugs: ["fastigheter", "mallar"],
      apps,
      sidebarItemsBySlug,
    });
    expect(payload.pages).toEqual([
      {
        slug: "fastigheter",
        label: "Fastigheter",
        section: "Workspace",
        icon: "building-2",
        badge: "1",
        hasSidebarItems: true,
        uri: "ui://executor/fastigheter/index.html",
        mimeType: MCP_APP_MIME_TYPE,
        uiUrl: "/api/workspace-mcp-apps/ui?slug=fastigheter&w=w1&r=2",
      },
      {
        slug: "mallar",
        label: "Mallar",
        section: "Appar",
        icon: "app-window",
        uri: "ui://executor/mallar/index.html",
        mimeType: MCP_APP_MIME_TYPE,
        uiUrl: "/api/workspace-mcp-apps/ui?slug=mallar&w=w1&r=2",
      },
    ]);
  });

  it("hardens MCP App HTML with CSP + document/theme/cookie bootstraps and rejects oversized payloads", () => {
    const hardened = hardenWorkspaceMcpHtml("<!doctype html><html><body>hi</body></html>", {
      csp: { connectDomains: ["https://api.example.test"] },
    });
    expect(hardened).toContain('http-equiv="Content-Security-Policy"');
    expect(hardened).toContain("connect-src https://api.example.test");
    expect(hardened).toContain("document.documentElement.style.colorScheme");
    expect(hardened).toContain('Object.defineProperty(document,"cookie"');
    const firstScript = hardened!.slice(hardened!.indexOf("<script>")).split("</script>")[0];
    expect(firstScript, "the document bootstrap runs before any other script").toContain(
      MCP_APP_DOCUMENT_MESSAGE,
    );
    expect(hardened!.indexOf('http-equiv="Content-Security-Policy"')).toBeLessThan(
      hardened!.indexOf("<script>"),
    );

    expect(hardenWorkspaceMcpHtml("   ", undefined)).toBeNull();
    expect(hardenWorkspaceMcpHtml("a".repeat(MCP_APP_MAX_HTML_BYTES + 1), undefined)).toBeNull();
  });
});

interface McpCall {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | undefined;
}

const fakeExecutor = (calls: Array<McpCall>, answerToolCall?: (attempt: number) => Response) =>
  HttpClient.make((request) => {
    const body =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
    const method = body === "" ? request.method : (JSON.parse(body) as { method: string }).method;
    calls.push({ url: request.url, method, authorization: request.headers.authorization });
    if (method === "tools/call" && answerToolCall) {
      const attempt = calls.filter((call) => call.method === "tools/call").length;
      return Effect.succeed(HttpClientResponse.fromWeb(request, answerToolCall(attempt)));
    }
    const result =
      method === "resources/list"
        ? {
            resources: [
              {
                uri: "ui://executor/plana-mallar/index.html",
                name: "Plana Mallar",
                mimeType: MCP_APP_MIME_TYPE,
              },
            ],
          }
        : {};
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({ jsonrpc: "2.0", id: 1, result }, { headers: { "mcp-session-id": "s1" } }),
      ),
    );
  });

/** The settings a policy document leaves in force over the built-in defaults. */
const settingsUnderPolicy = (document: ManagedPolicyDocument) =>
  ManagedPolicy.fromDocument("/test/policy.json", document).pipe(
    Effect.map((policy) => policy.settings.applyLocks(DEFAULT_SERVER_SETTINGS)),
  );

const workspaceRoutes = (
  workspaceMcp: typeof DEFAULT_SERVER_SETTINGS.workspaceMcp,
  env: Record<string, string>,
  executor: HttpClient.HttpClient,
  scopes: ReadonlyArray<AuthEnvironmentScope> = [
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
  ],
) =>
  Effect.gen(function* () {
    const routes = WorkspaceMcpAppsHttp.layer.pipe(
      Layer.provide(ServerSettings.ServerSettingsService.layerTest({ workspaceMcp })),
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateHttpRequest: () => Effect.succeed({ scopes } as never),
        }),
      ),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, executor)),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      (web) => Effect.promise(() => web.dispose()),
    );
    return (path: string, init?: RequestInit) =>
      Effect.promise(() => handler(new Request(`http://localhost${path}`, init)));
  });

const readPages = (response: Response) =>
  Effect.promise(() => response.json() as Promise<WorkspaceMcpAppsHttp.WorkspaceMcpAppsPayload>);

const requestPages = (
  workspaceMcp: typeof DEFAULT_SERVER_SETTINGS.workspaceMcp,
  env: Record<string, string>,
  calls: Array<McpCall>,
) =>
  Effect.gen(function* () {
    const request = yield* workspaceRoutes(workspaceMcp, env, fakeExecutor(calls));
    return yield* readPages(yield* request("/api/workspace-mcp-apps/pages"));
  }).pipe(Effect.scoped);

/** An Executor whose app list and UI can change, and which pushes list-changed notifications. */
const liveExecutor = () => {
  const methods: Array<string> = [];
  const apps = new Map<string, { html: string; version?: string }>([
    ["plana-mallar", { html: "<!doctype html><p>v1</p>", version: "dpl_1" }],
  ]);
  let push: ((line: string) => void) | null = null;
  let closeStream = () => undefined as void;
  const { promise: streamOpened, resolve: openedStream } = Promise.withResolvers<void>();
  const client = HttpClient.make((request) => {
    if (request.method === "GET") {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          push = (line) => controller.enqueue(new TextEncoder().encode(`${line}\n\n`));
          closeStream = () => controller.close();
        },
      });
      openedStream();
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(stream, { headers: { "content-type": "text/event-stream" } }),
        ),
      );
    }
    const body =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
    const rpc = JSON.parse(body) as { method: string; params: { uri?: string } };
    methods.push(rpc.method);
    const uiUri = (slug: string) => `ui://executor/${slug}/index.html`;
    const meta = (version?: string) => (version === undefined ? {} : { _meta: { version } });
    const result =
      rpc.method === "resources/list"
        ? {
            resources: [...apps].map(([slug, app]) => ({
              uri: uiUri(slug),
              name: slug,
              mimeType: MCP_APP_MIME_TYPE,
              ...meta(app.version),
            })),
          }
        : rpc.method === "resources/read"
          ? {
              contents: [...apps]
                .filter(([slug]) => uiUri(slug) === rpc.params.uri)
                .map(([slug, app]) => ({
                  uri: uiUri(slug),
                  mimeType: MCP_APP_MIME_TYPE,
                  text: app.html,
                  ...meta(app.version),
                })),
            }
          : {};
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({ jsonrpc: "2.0", id: 1, result }, { headers: { "mcp-session-id": "s1" } }),
      ),
    );
  });
  return {
    client,
    apps,
    listCalls: () => methods.filter((method) => method === "resources/list").length,
    streamOpened,
    notifyListChanged: () =>
      push?.(`data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed"}`),
    close: () => closeStream(),
  };
};

const readUntil = (reader: ReadableStreamDefaultReader<Uint8Array>, needle: string) =>
  Effect.promise(async () => {
    let seen = "";
    while (!seen.includes(needle)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`stream ended before ${needle}`);
      seen += new TextDecoder().decode(value);
    }
  });

effectIt.layer(NodeServices.layer)("workspace MCP apps configured by policy", (it) => {
  it.effect("discovers apps at the URL a policy locks, with the environment token", () =>
    Effect.gen(function* () {
      const settings = yield* settingsUnderPolicy({
        schemaVersion: 1,
        organization: "Example Corp",
        settings: {
          "workspaceMcp.url": { value: "http://executor.test:4799", locked: true },
        },
      });
      const calls: Array<McpCall> = [];
      const payload = yield* requestPages(
        settings.workspaceMcp,
        { T3CODE_WORKSPACE_MCP_TOKEN: "env-token" },
        calls,
      );
      assert.deepEqual(
        payload.pages.map((page) => page.slug),
        ["plana-mallar"],
      );
      assert.deepEqual(
        calls.map(({ url, method }) => [url, method]),
        [
          ["http://executor.test:4799/mcp", "initialize"],
          ["http://executor.test:4799/mcp", "resources/list"],
        ],
      );
      assert.isTrue(calls.every((call) => call.authorization === "Bearer env-token"));
    }),
  );

  it.effect("turns the apps off when nothing configures a URL", () =>
    Effect.gen(function* () {
      const calls: Array<McpCall> = [];
      const payload = yield* requestPages(
        DEFAULT_SERVER_SETTINGS.workspaceMcp,
        { T3CODE_WORKSPACE_MCP_TOKEN: "env-token" },
        calls,
      );
      assert.isFalse(payload.status.configured);
      assert.deepEqual(payload.pages, []);
      assert.deepEqual(calls, []);
    }),
  );

  it.effect("refuses a policy that puts the token in plain text", () =>
    Effect.gen(function* () {
      const refused = yield* settingsUnderPolicy({
        schemaVersion: 1,
        organization: "Example Corp",
        settings: { "workspaceMcp.token": { value: "plaintext-token", locked: true } },
      }).pipe(Effect.flip);
      assert.include(refused.reason, "holds a credential");
      // The cloud control plane validates with the shared contract alone.
      const shared = validateManagedServerSettings({
        "workspaceMcp.token": { value: "plaintext-token", locked: true },
      });
      assert.equal(shared._tag, "Invalid");

      const byReference = yield* settingsUnderPolicy({
        schemaVersion: 1,
        organization: "Example Corp",
        settings: {
          "workspaceMcp.token": {
            value: { provider: "onepassword", reference: "op://Plana/executor/token" },
            locked: true,
          },
        },
      });
      assert.deepEqual(byReference.workspaceMcp.token as unknown, {
        provider: "onepassword",
        reference: "op://Plana/executor/token",
      });
    }),
  );
});

effectIt.layer(NodeServices.layer)("workspace MCP app access", (it) => {
  const workspaceMcp = { url: "http://executor.test:4799", token: "" };
  const callToolFrom = (workspace: string) => ({
    method: "POST",
    body: JSON.stringify({
      slug: "plana-mallar",
      name: "templates.list",
      arguments: {},
      workspace,
    }),
  });
  const workspaceOf = (request: (path: string) => Effect.Effect<Response>) =>
    request("/api/workspace-mcp-apps/pages").pipe(
      Effect.flatMap(readPages),
      Effect.map((payload) => new URLSearchParams(payload.pages[0]!.uiUrl.split("?")[1]).get("w")!),
    );

  it.effect("needs the read scope to list apps and the operate scope to call a tool", () =>
    Effect.gen(function* () {
      const calls: Array<McpCall> = [];
      const unscoped = yield* workspaceRoutes(workspaceMcp, {}, fakeExecutor(calls), []);
      assert.equal((yield* unscoped("/api/workspace-mcp-apps/pages")).status, 403);

      const readOnly = yield* workspaceRoutes(workspaceMcp, {}, fakeExecutor(calls), [
        AuthOrchestrationReadScope,
      ]);
      assert.equal((yield* readOnly("/api/workspace-mcp-apps/pages")).status, 200);
      const refused = yield* readOnly(
        "/api/workspace-mcp-apps/call-tool",
        callToolFrom(yield* workspaceOf(readOnly)),
      );
      assert.equal(refused.status, 403);
      assert.notInclude(
        calls.map((call) => call.method),
        "tools/call",
        "a refused tool call never reaches the workspace server",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("sends a tool call that the workspace server rejected only once", () =>
    Effect.gen(function* () {
      const calls: Array<McpCall> = [];
      const request = yield* workspaceRoutes(
        workspaceMcp,
        {},
        fakeExecutor(calls, () =>
          Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } }),
        ),
      );
      const workspace = yield* workspaceOf(request);
      calls.length = 0;
      const response = yield* request("/api/workspace-mcp-apps/call-tool", callToolFrom(workspace));
      const outcome = (yield* Effect.promise(() => response.json())) as { isError?: boolean };
      assert.isTrue(outcome.isError);
      assert.deepEqual(
        calls.map((call) => call.method),
        ["resources/list", "tools/call"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a tool call from a frame loaded for another workspace", () =>
    Effect.gen(function* () {
      const calls: Array<McpCall> = [];
      const request = yield* workspaceRoutes(workspaceMcp, {}, fakeExecutor(calls));
      const response = yield* request(
        "/api/workspace-mcp-apps/call-tool",
        callToolFrom("elsewhere"),
      );
      assert.equal(response.status, 409);
      assert.deepEqual(calls, []);
    }).pipe(Effect.scoped),
  );

  it.effect("re-initializes and retries once when the server forgot the session", () =>
    Effect.gen(function* () {
      const calls: Array<McpCall> = [];
      const request = yield* workspaceRoutes(
        workspaceMcp,
        {},
        fakeExecutor(calls, (attempt) =>
          attempt === 1
            ? new Response("", { status: 404 })
            : Response.json({
                jsonrpc: "2.0",
                id: 1,
                result: { structuredContent: { execution: { value: [{ ok: true, value: 7 }] } } },
              }),
        ),
      );
      const workspace = yield* workspaceOf(request);
      calls.length = 0;
      const response = yield* request("/api/workspace-mcp-apps/call-tool", callToolFrom(workspace));
      const outcome = (yield* Effect.promise(() => response.json())) as {
        structuredContent?: unknown;
      };
      assert.equal(outcome.structuredContent, 7);
      assert.deepEqual(
        calls.map((call) => call.method),
        ["resources/list", "tools/call", "initialize", "tools/call"],
      );
    }).pipe(Effect.scoped),
  );
});

effectIt.layer(NodeServices.layer)("workspace MCP app discovery and UI caching", (it) => {
  const workspaceMcp = { url: "http://executor.test:4799", token: "" };

  it.effect("refreshes discovery on a list-changed notification and never serves it stale", () =>
    Effect.gen(function* () {
      const executor = liveExecutor();
      const request = yield* workspaceRoutes(workspaceMcp, {}, executor.client);
      const pages = () => request("/api/workspace-mcp-apps/pages").pipe(Effect.flatMap(readPages));

      yield* pages();
      yield* pages();
      assert.equal(executor.listCalls(), 2, "without a notification stream every request lists");

      const events = yield* request("/api/workspace-mcp-apps/events");
      const reader = events.body!.getReader();
      yield* Effect.promise(() => executor.streamOpened);
      yield* readUntil(reader, "resources_changed");
      yield* pages();
      yield* pages();
      assert.equal(executor.listCalls(), 3, "while notifications flow, discovery is reused");

      executor.apps.set("plana-lagstiftning", { html: "<p>new</p>", version: "dpl_9" });
      executor.notifyListChanged();
      yield* readUntil(reader, "resources_changed");
      const refreshed = yield* pages();
      assert.equal(executor.listCalls(), 4);
      assert.deepEqual(
        refreshed.pages.map((page) => page.slug),
        ["plana-lagstiftning", "plana-mallar"],
      );

      executor.close();
      yield* Effect.promise(() => reader.cancel());
    }).pipe(Effect.scoped),
  );

  it.effect("serves a versioned UI as immutable HTML and a changed UI at a new URL", () =>
    Effect.gen(function* () {
      const executor = liveExecutor();
      const request = yield* workspaceRoutes(workspaceMcp, {}, executor.client);
      const uiUrlOf = (slug: string) =>
        request("/api/workspace-mcp-apps/pages").pipe(
          Effect.flatMap(readPages),
          Effect.map((payload) => payload.pages.find((page) => page.slug === slug)!.uiUrl),
        );
      const fetchUi = (url: string) =>
        request(url).pipe(
          Effect.flatMap((response) =>
            Effect.promise(async () => ({
              status: response.status,
              contentType: response.headers.get("content-type"),
              cacheControl: response.headers.get("cache-control"),
              sandbox: response.headers.get("content-security-policy"),
              body: await response.text(),
            })),
          ),
        );

      const v1Url = yield* uiUrlOf("plana-mallar");
      assert.include(v1Url, "v=dpl_1");
      const v1 = yield* fetchUi(v1Url);
      assert.equal(v1.status, 200);
      assert.equal(v1.contentType, "text/html; charset=utf-8");
      assert.equal(v1.cacheControl, "private, max-age=31536000, immutable");
      assert.equal(v1.sandbox, "sandbox allow-scripts allow-forms allow-downloads");
      assert.include(v1.body, "<p>v1</p>");
      assert.equal(yield* uiUrlOf("plana-mallar"), v1Url, "an unchanged version keeps its URL");

      executor.apps.set("plana-mallar", { html: "<!doctype html><p>v2</p>", version: "dpl_2" });
      const v2Url = yield* uiUrlOf("plana-mallar");
      assert.notEqual(v2Url, v1Url);
      const v2 = yield* fetchUi(v2Url);
      assert.equal(v2.cacheControl, "private, max-age=31536000, immutable");
      assert.include(v2.body, "<p>v2</p>");
      const staleUrl = yield* fetchUi(v1Url);
      assert.equal(staleUrl.cacheControl, "no-store", "an old URL never caches the new UI");

      const otherWorkspace = yield* fetchUi(v2Url.replace(/w=[^&]+/, "w=elsewhere"));
      assert.equal(otherWorkspace.cacheControl, "no-store");
      const olderHardening = yield* fetchUi(v2Url.replace(/r=[^&]+/, "r=1"));
      assert.equal(olderHardening.cacheControl, "no-store", "a new hardening never reuses a URL");

      executor.apps.set("plana-mallar", { html: "<!doctype html><p>unversioned</p>" });
      const unversionedUrl = yield* uiUrlOf("plana-mallar");
      assert.notInclude(unversionedUrl, "v=");
      assert.equal((yield* fetchUi(unversionedUrl)).cacheControl, "no-store");

      assert.equal((yield* fetchUi("/api/workspace-mcp-apps/ui?slug=elsewhere&w=x")).status, 404);
    }).pipe(Effect.scoped),
  );
});
