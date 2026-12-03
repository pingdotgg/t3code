import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it as effectIt } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicyDocument,
  validateManagedServerSettings,
} from "@t3tools/contracts";
import { MCP_APP_MAX_HTML_BYTES, MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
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
      },
      {
        slug: "mallar",
        label: "Mallar",
        section: "Appar",
        icon: "app-window",
        uri: "ui://executor/mallar/index.html",
        mimeType: MCP_APP_MIME_TYPE,
      },
    ]);
  });

  it("hardens MCP App HTML with CSP + theme/cookie bootstraps and rejects oversized payloads", () => {
    const hardened = hardenWorkspaceMcpHtml("<!doctype html><html><body>hi</body></html>", {
      csp: { connectDomains: ["https://api.example.test"] },
    });
    expect(hardened).toContain('http-equiv="Content-Security-Policy"');
    expect(hardened).toContain("connect-src https://api.example.test");
    expect(hardened).toContain("document.documentElement.style.colorScheme");
    expect(hardened).toContain('Object.defineProperty(document,"cookie"');

    expect(hardenWorkspaceMcpHtml("   ", undefined)).toBeNull();
    expect(hardenWorkspaceMcpHtml("a".repeat(MCP_APP_MAX_HTML_BYTES + 1), undefined)).toBeNull();
  });
});

interface McpCall {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | undefined;
}

const fakeExecutor = (calls: Array<McpCall>) =>
  HttpClient.make((request) => {
    const body =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
    const method = body === "" ? request.method : (JSON.parse(body) as { method: string }).method;
    calls.push({ url: request.url, method, authorization: request.headers.authorization });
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

const requestPages = (
  workspaceMcp: typeof DEFAULT_SERVER_SETTINGS.workspaceMcp,
  env: Record<string, string>,
  calls: Array<McpCall>,
) =>
  Effect.gen(function* () {
    const routes = WorkspaceMcpAppsHttp.layer.pipe(
      Layer.provide(ServerSettings.ServerSettingsService.layerTest({ workspaceMcp })),
      Layer.provideMerge(
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateHttpRequest: () => Effect.succeed({} as never),
        }),
      ),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, fakeExecutor(calls))),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      (web) => Effect.promise(() => web.dispose()),
    );
    const response = yield* Effect.promise(() =>
      handler(new Request("http://localhost/api/workspace-mcp-apps/pages")),
    );
    return (yield* Effect.promise(() =>
      response.json(),
    )) as WorkspaceMcpAppsHttp.WorkspaceMcpAppsPayload;
  }).pipe(Effect.scoped);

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
