/**
 * SEP-1865 Workspace MCP Apps HTTP bridge (`/api/workspace-mcp-apps/*`).
 * Configured by the `workspaceMcp` server setting; `T3CODE_WORKSPACE_MCP_TOKEN` supplies the
 * token when the setting has none, as a sandbox bootstrap injects it.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest for a URL cache key.
import * as NodeCrypto from "node:crypto";

import {
  type AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type ServerSettings,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppCsp,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MIME_TYPE,
  readMcpAppCsp,
} from "@t3tools/shared/mcpApp";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettingsService from "../serverSettings.ts";

const NO_STORE = { "cache-control": "no-store" };
const IMMUTABLE = "private, max-age=31536000, immutable";
// Matches the iframe's sandbox, so the document gets an opaque origin even when opened directly.
const UI_DOCUMENT_SANDBOX = "sandbox allow-scripts allow-forms allow-downloads";
const UI_PATH = "/api/workspace-mcp-apps/ui";
// Part of every UI URL and of the immutable check. Bump it whenever hardenWorkspaceMcpHtml changes.
const UI_DOCUMENT_REVISION = "2";
const TOOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const ROOT_URI_RE = /^ui:\/\/[^/]+\/([^/]+)\/index\.html$/i;
const ITEM_URI_RE = /^ui:\/\/[^/]+\/([^/]+)\/items\/(.+)$/i;
const utf8Encoder = new TextEncoder();

export interface WorkspaceMcpAppPage {
  readonly slug: string;
  readonly label: string;
  readonly section: string;
  readonly icon: string;
  readonly badge?: string;
  readonly hasSidebarItems?: boolean;
  readonly uri: string;
  readonly mimeType: "text/html;profile=mcp-app";
  /** The resource's `_meta.version`; absent when the server does not version its UI. */
  readonly version?: string;
  /** Where the UI document is served. Keyed by workspace and version, so a new UI gets a new URL. */
  readonly uiUrl: string;
}

export interface WorkspaceMcpAppSidebarItem {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly uri: string;
}

export interface WorkspaceMcpAppsStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly host: string;
  readonly discoveredSlugs: ReadonlyArray<string>;
  readonly lastFetchedAt: number;
  readonly error?: string;
}

export interface WorkspaceMcpAppsPayload {
  readonly pages: ReadonlyArray<WorkspaceMcpAppPage>;
  readonly sidebarItemsBySlug: Readonly<Record<string, ReadonlyArray<WorkspaceMcpAppSidebarItem>>>;
  readonly status: WorkspaceMcpAppsStatus;
}

interface McpResourceRecord {
  readonly uri?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly mimeType?: unknown;
  readonly _meta?: unknown;
}

interface DiscoveredApp {
  readonly slug: string;
  readonly name: string;
  readonly description?: string;
  readonly uri: string;
  readonly version?: string;
}

interface DiscoveryCache {
  readonly fetchedAt: number;
  readonly connected: boolean;
  readonly host: string;
  readonly workspaceKey: string;
  readonly discoveredSlugs: ReadonlyArray<string>;
  readonly apps: ReadonlyArray<DiscoveredApp>;
  readonly sidebarItemsBySlug: Readonly<Record<string, ReadonlyArray<WorkspaceMcpAppSidebarItem>>>;
  readonly error?: string;
}

interface McpEndpointConfig {
  readonly mcpUrl: string;
  readonly hostLabel: string;
  readonly token: string;
}

class WorkspaceMcpRequestError extends Schema.TaggedError<WorkspaceMcpRequestError>()(
  "WorkspaceMcpRequestError",
  // Set when the server no longer knows the session the request carried.
  { message: Schema.String, sessionExpired: Schema.optional(Schema.Boolean) },
) {}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const WorkspaceMcpEvent = Schema.Struct({
  type: Schema.Literals(["connected", "resources_changed"]),
  ts: Schema.Number,
});
type WorkspaceMcpEvent = typeof WorkspaceMcpEvent.Type;

const encodeWorkspaceMcpEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(WorkspaceMcpEvent)),
);

function splitSubtitleAndBadge(description?: string): { subtitle?: string; badge?: string } {
  if (!description) return {};
  const parts = description
    .split("·")
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    return {
      ...(parts[0] ? { subtitle: parts[0] } : {}),
      badge: parts.slice(1).join(" · "),
    };
  }
  return { subtitle: description };
}

function readResourceVersion(meta: unknown): string | undefined {
  if (!Predicate.isObject(meta) || typeof meta.version !== "string") return undefined;
  return meta.version.trim() || undefined;
}

/** Identifies the configured endpoint inside UI URLs, so a new workspace never hits an old cache. */
function workspaceMcpKey(mcpUrl: string): string {
  return NodeCrypto.createHash("sha256").update(mcpUrl).digest("hex").slice(0, 16);
}

function workspaceMcpUiUrl(slug: string, workspaceKey: string, version?: string): string {
  const params = new URLSearchParams({ slug, w: workspaceKey, r: UI_DOCUMENT_REVISION });
  if (version !== undefined) params.set("v", version);
  return `${UI_PATH}?${params.toString()}`;
}

export function parseWorkspaceMcpResources(resources: ReadonlyArray<unknown>): {
  readonly apps: ReadonlyArray<DiscoveredApp>;
  readonly sidebarItemsBySlug: Record<string, Array<WorkspaceMcpAppSidebarItem>>;
} {
  const appsBySlug = new Map<string, DiscoveredApp>();
  const sidebarItemsBySlug: Record<string, Array<WorkspaceMcpAppSidebarItem>> = {};

  for (const raw of resources) {
    if (!Predicate.isObject(raw)) continue;
    const resource = raw as McpResourceRecord;
    const mimeType =
      typeof resource.mimeType === "string"
        ? resource.mimeType.replace(/\s+/g, "").toLowerCase()
        : "";
    if (mimeType !== MCP_APP_MIME_TYPE || typeof resource.uri !== "string") continue;

    const rootMatch = ROOT_URI_RE.exec(resource.uri);
    if (rootMatch?.[1]) {
      const slug = decodeURIComponent(rootMatch[1]);
      const version = readResourceVersion(resource._meta);
      appsBySlug.set(slug, {
        slug,
        name:
          typeof resource.name === "string" && resource.name.trim() !== ""
            ? resource.name.trim()
            : slug,
        ...(typeof resource.description === "string" ? { description: resource.description } : {}),
        uri: resource.uri,
        ...(version === undefined ? {} : { version }),
      });
      continue;
    }

    const itemMatch = ITEM_URI_RE.exec(resource.uri);
    if (itemMatch?.[1] && itemMatch[2]) {
      const slug = decodeURIComponent(itemMatch[1]);
      const id = decodeURIComponent(itemMatch[2]);
      const { subtitle, badge } = splitSubtitleAndBadge(
        typeof resource.description === "string" ? resource.description : undefined,
      );
      const list = (sidebarItemsBySlug[slug] ??= []);
      list.push({
        id,
        label:
          typeof resource.name === "string" && resource.name.trim() !== ""
            ? resource.name.trim()
            : id,
        ...(subtitle ? { subtitle } : {}),
        ...(badge ? { badge } : {}),
        uri: resource.uri,
      });
    }
  }

  return {
    apps: [...appsBySlug.values()],
    sidebarItemsBySlug,
  };
}

export function hardenWorkspaceMcpHtml(html: string, metaUi: unknown): string | null {
  if (html.trim() === "" || utf8Encoder.encode(html).byteLength > MCP_APP_MAX_HTML_BYTES) {
    return null;
  }
  const csp = Predicate.isObject(metaUi) ? readMcpAppCsp(metaUi.csp) : undefined;
  // The document bootstrap goes last so it is the document's first script, as upstream applies it.
  return injectMcpAppDocumentBootstrap(
    injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(injectMcpAppCsp(html, csp))),
  );
}

/** The endpoint `url` names, or null when it is empty or not an http(s) URL. */
function parseWorkspaceMcpUrl(rawUrl: string): Omit<McpEndpointConfig, "token"> | null {
  if (!URL.canParse(rawUrl)) return null;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const trimmed = rawUrl.replace(/\/+$/, "");
  return {
    mcpUrl: trimmed.endsWith("/mcp") ? trimmed : `${trimmed}/mcp`,
    hostLabel: parsed.host,
  };
}

const parseJsonRpcResponse = Effect.fn("WorkspaceMcpApps.parseJsonRpcResponse")(function* (
  text: string,
  contentType: string,
  method: string,
) {
  let payload = text;
  if (contentType.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("data:"));
    if (!dataLine) {
      return yield* new WorkspaceMcpRequestError({
        message: `Empty SSE response from MCP ${method}`,
      });
    }
    payload = dataLine.slice(5).trim();
  }
  const decoded = yield* decodeUnknownJson(payload).pipe(
    Effect.mapError(
      () => new WorkspaceMcpRequestError({ message: `Invalid JSON from MCP ${method}` }),
    ),
  );
  if (!Predicate.isObject(decoded)) {
    return yield* new WorkspaceMcpRequestError({
      message: `Unexpected JSON-RPC response from MCP ${method}`,
    });
  }
  return decoded as Record<string, unknown>;
});

export function buildWorkspaceAppsPayload(cache: DiscoveryCache): WorkspaceMcpAppsPayload {
  const sorted = [...cache.apps].sort((a, b) => {
    const aHasItems = (cache.sidebarItemsBySlug[a.slug]?.length ?? 0) > 0 ? 0 : 1;
    const bHasItems = (cache.sidebarItemsBySlug[b.slug]?.length ?? 0) > 0 ? 0 : 1;
    if (aHasItems !== bHasItems) return aHasItems - bHasItems;
    return a.name.localeCompare(b.name);
  });

  const pages: Array<WorkspaceMcpAppPage> = sorted.map((app) => {
    const items = cache.sidebarItemsBySlug[app.slug] ?? [];
    const hasSidebarItems = items.length > 0;
    return {
      slug: app.slug,
      label: app.name,
      section: hasSidebarItems ? "Workspace" : "Appar",
      icon: hasSidebarItems ? "building-2" : "app-window",
      ...(hasSidebarItems ? { badge: String(items.length), hasSidebarItems: true } : {}),
      uri: app.uri,
      mimeType: MCP_APP_MIME_TYPE,
      ...(app.version === undefined ? {} : { version: app.version }),
      uiUrl: workspaceMcpUiUrl(app.slug, cache.workspaceKey, app.version),
    };
  });

  return {
    pages,
    sidebarItemsBySlug: cache.sidebarItemsBySlug,
    status: {
      configured: true,
      connected: cache.connected,
      host: cache.host,
      discoveredSlugs: cache.discoveredSlugs,
      lastFetchedAt: cache.fetchedAt,
      ...(cache.error ? { error: cache.error } : {}),
    },
  };
}

const unconfiguredPayload: WorkspaceMcpAppsPayload = {
  pages: [],
  sidebarItemsBySlug: {},
  status: {
    configured: false,
    connected: false,
    host: "",
    discoveredSlugs: [],
    lastFetchedAt: 0,
  },
};

interface ExecutorCallResultEntry {
  readonly ok?: boolean;
  readonly value?: unknown;
  readonly error?: unknown;
}

const requireSessionScope = Effect.fn("WorkspaceMcpApps.requireSessionScope")(function* (
  scope: AuthEnvironmentScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "Unauthorized" },
      { status: 401, headers: NO_STORE },
    );
  }
  if (!session.value.scopes.includes(scope)) {
    return HttpServerResponse.jsonUnsafe(
      { error: `Requires the ${scope} scope` },
      { status: 403, headers: NO_STORE },
    );
  }
  return null;
});

const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient;
    const settingsService = yield* ServerSettingsService.ServerSettingsService;
    const secretResolver = yield* SecretResolver.SecretResolver;
    const envToken = yield* Config.option(Config.Redacted("T3CODE_WORKSPACE_MCP_TOKEN")).pipe(
      Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
    );
    const eventsPubSub = yield* PubSub.unbounded<WorkspaceMcpEvent>();

    // A named secret that cannot be read fails rather than falling back to the environment token.
    const resolveEndpointConfig = Effect.fn("WorkspaceMcpApps.resolveEndpointConfig")(function* (
      settings: ServerSettings["workspaceMcp"],
    ): Effect.fn.Return<McpEndpointConfig | null, WorkspaceMcpRequestError> {
      const endpoint = parseWorkspaceMcpUrl(settings.url);
      if (endpoint === null) return null;
      const settingsToken = yield* requireSettingsSecret(secretResolver, settings.token).pipe(
        Effect.mapError((error) => new WorkspaceMcpRequestError({ message: error.message })),
      );
      const token =
        settingsToken.trim() ||
        Option.match(envToken, {
          onNone: () => "",
          onSome: (value) => Redacted.value(value).trim(),
        });
      return { ...endpoint, token };
    });

    const currentEndpointConfig = settingsService.getSettings.pipe(
      Effect.mapError(
        () => new WorkspaceMcpRequestError({ message: "Could not read server settings" }),
      ),
      Effect.flatMap((settings) => resolveEndpointConfig(settings.workspaceMcp)),
    );

    let cachedSession: { mcpUrl: string; token: string; sessionId: string | null } | null = null;
    // Discovery stays cached only while the upstream notification stream is open, since only that
    // stream says when the list changes. The generation drops a fetch that raced an invalidation.
    let discoveryCache: DiscoveryCache | null = null;
    let discoveryGeneration = 0;
    let upstreamListening = false;
    const invalidateDiscovery = () => {
      discoveryCache = null;
      discoveryGeneration += 1;
    };
    let rpcSeq = 1;
    const activeSubscribers = yield* Ref.make(0);
    let upstreamFiber: Fiber.Fiber<void, never> | null = null;

    const postMcp = Effect.fn("WorkspaceMcpApps.postMcp")(function* (
      cfg: McpEndpointConfig,
      method: string,
      params: Record<string, unknown>,
      sessionId: string | null,
    ) {
      let req = HttpClientRequest.post(cfg.mcpUrl).pipe(
        HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
        HttpClientRequest.bodyJsonUnsafe({
          jsonrpc: "2.0",
          id: rpcSeq++,
          method,
          params,
        }),
      );
      if (cfg.token) {
        req = HttpClientRequest.setHeader(req, "authorization", `Bearer ${cfg.token}`);
      }
      if (sessionId) {
        req = HttpClientRequest.setHeader(req, "mcp-session-id", sessionId);
      }
      const res = yield* httpClient.execute(req).pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceMcpRequestError({
              message: cause instanceof Error ? cause.message : `MCP request failed on ${method}`,
            }),
        ),
      );
      const text = yield* res.text.pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceMcpRequestError({
              message: cause instanceof Error ? cause.message : `Failed reading MCP ${method}`,
            }),
        ),
      );
      if (res.status < 200 || res.status >= 300) {
        return yield* new WorkspaceMcpRequestError({
          message: `MCP HTTP ${res.status} on ${method}`,
          sessionExpired: res.status === 404 && sessionId !== null,
        });
      }
      const nextSid = res.headers["mcp-session-id"] ?? sessionId;
      const contentType = res.headers["content-type"] ?? "";
      const json = yield* parseJsonRpcResponse(text, contentType, method);
      return { sessionId: nextSid, json };
    });

    const ensureMcpSession = Effect.fn("WorkspaceMcpApps.ensureMcpSession")(function* (
      cfg: McpEndpointConfig,
    ) {
      if (
        cachedSession &&
        cachedSession.mcpUrl === cfg.mcpUrl &&
        cachedSession.token === cfg.token &&
        cachedSession.sessionId !== null
      ) {
        return cachedSession.sessionId;
      }

      const init = yield* postMcp(
        cfg,
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {
            extensions: {
              [MCP_APP_EXTENSION_ID]: {
                mimeTypes: [MCP_APP_MIME_TYPE],
              },
            },
          },
          clientInfo: { name: "t3-workspace-mcp-apps", version: "0.1.0" },
        },
        null,
      );

      if (init.json.error) {
        const errObj = init.json.error as { message?: string };
        return yield* new WorkspaceMcpRequestError({
          message: `MCP initialize error: ${errObj.message ?? "unknown error"}`,
        });
      }

      cachedSession = {
        mcpUrl: cfg.mcpUrl,
        token: cfg.token,
        sessionId: init.sessionId,
      };
      return init.sessionId;
    });

    const mcpRequest = Effect.fn("WorkspaceMcpApps.mcpRequest")(function* (
      cfg: McpEndpointConfig,
      method: string,
      params: Record<string, unknown>,
      retry = true,
    ): Effect.fn.Return<Record<string, unknown>, WorkspaceMcpRequestError> {
      const attempt = Effect.gen(function* () {
        const sid = yield* ensureMcpSession(cfg);
        const { json } = yield* postMcp(cfg, method, params, sid);
        if (json.error) {
          const errObj = json.error as { message?: string };
          return yield* new WorkspaceMcpRequestError({
            message: errObj.message ?? "MCP request failed",
          });
        }
        return (json.result as Record<string, unknown>) ?? {};
      });
      // Only a request the server never ran is safe to repeat, so a tool call never runs twice.
      return yield* attempt.pipe(
        Effect.catch((err) => {
          if (!retry || err.sessionExpired !== true) return Effect.fail(err);
          cachedSession = null;
          return mcpRequest(cfg, method, params, false);
        }),
      );
    });

    const discoverWorkspaceApps = Effect.fn("WorkspaceMcpApps.discover")(function* (
      cfg: McpEndpointConfig,
      forceRefresh: boolean,
    ) {
      const workspaceKey = workspaceMcpKey(cfg.mcpUrl);
      if (
        !forceRefresh &&
        upstreamListening &&
        discoveryCache !== null &&
        discoveryCache.workspaceKey === workspaceKey
      ) {
        return discoveryCache;
      }
      const now = yield* Clock.currentTimeMillis;
      const generation = discoveryGeneration;
      const result = yield* mcpRequest(cfg, "resources/list", {}).pipe(
        Effect.map((res): DiscoveryCache => {
          const resources = Array.isArray(res.resources) ? res.resources : [];
          const { apps, sidebarItemsBySlug } = parseWorkspaceMcpResources(resources);
          const discoveredSlugs = apps.map((app) => app.slug).sort((a, b) => a.localeCompare(b));
          return {
            fetchedAt: now,
            connected: true,
            host: cfg.hostLabel,
            workspaceKey,
            discoveredSlugs,
            apps,
            sidebarItemsBySlug,
          };
        }),
        Effect.catch((err) =>
          Effect.succeed<DiscoveryCache>({
            fetchedAt: now,
            connected: false,
            host: cfg.hostLabel,
            workspaceKey,
            discoveredSlugs: [],
            apps: [],
            sidebarItemsBySlug: {},
            error: err.message,
          }),
        ),
      );
      if (generation === discoveryGeneration) discoveryCache = result;
      return result;
    });

    const mcpCallWorkspaceTool = Effect.fn("WorkspaceMcpApps.callTool")(function* (
      cfg: McpEndpointConfig,
      slug: string,
      name: string,
      args: Record<string, unknown>,
    ) {
      const result = yield* mcpRequest(cfg, "tools/call", {
        name: "call",
        arguments: {
          calls: [{ path: `tools["${slug}"].${name}`, input: args }],
        },
      });

      if (result.isError) {
        const content = Array.isArray(result.content) ? result.content : [];
        const firstText = content.find(
          (entry): entry is { text: string } =>
            Predicate.isObject(entry) && typeof entry.text === "string",
        )?.text;
        return {
          isError: true,
          content: [{ type: "text", text: firstText ?? "Workspace MCP tool call failed" }],
        };
      }

      const structured = result.structuredContent as
        | { execution?: { value?: ReadonlyArray<ExecutorCallResultEntry> } }
        | undefined;
      let entries = structured?.execution?.value;
      if (!Array.isArray(entries)) {
        const content = Array.isArray(result.content) ? result.content : [];
        const firstText = content.find(
          (entry): entry is { text: string } =>
            Predicate.isObject(entry) && typeof entry.text === "string",
        )?.text;
        if (firstText) {
          const parsed = yield* decodeUnknownJson(firstText).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const parsedRecord = parsed as
            | { execution?: { value?: ReadonlyArray<ExecutorCallResultEntry> } }
            | undefined;
          entries = parsedRecord?.execution?.value;
        }
      }

      const entry = Array.isArray(entries) ? entries[0] : undefined;
      if (!entry || entry.ok === false) {
        const message =
          entry && entry.error !== undefined
            ? typeof entry.error === "string"
              ? entry.error
              : yield* encodeUnknownJson(entry.error).pipe(
                  Effect.orElseSucceed(() => String(entry.error)),
                )
            : `Tool call failed: ${slug}.${name}`;
        return {
          isError: true,
          content: [{ type: "text", text: message }],
        };
      }

      if (!name.endsWith(".list") && !name.endsWith(".search")) {
        invalidateDiscovery();
      }

      const serializedValue = yield* encodeUnknownJson(entry.value).pipe(
        Effect.orElseSucceed(() => "null"),
      );
      return {
        content: [{ type: "text", text: serializedValue }],
        structuredContent: entry.value,
      };
    });

    const upstreamSseLoop = Effect.gen(function* () {
      while ((yield* Ref.get(activeSubscribers)) > 0) {
        const cfg = yield* currentEndpointConfig.pipe(Effect.orElseSucceed(() => null));
        if (!cfg) break;
        const ok = yield* Effect.gen(function* () {
          const sid = yield* ensureMcpSession(cfg);
          let req = HttpClientRequest.get(cfg.mcpUrl).pipe(
            HttpClientRequest.setHeader("accept", "text/event-stream"),
          );
          if (cfg.token) {
            req = HttpClientRequest.setHeader(req, "authorization", `Bearer ${cfg.token}`);
          }
          if (sid) {
            req = HttpClientRequest.setHeader(req, "mcp-session-id", sid);
          }
          const res = yield* httpClient.execute(req);
          if (res.status < 200 || res.status >= 300) {
            cachedSession = null;
            return false;
          }
          let buffer = "";
          // A list fetched before the stream opened, or while it was down, may have missed a change.
          upstreamListening = true;
          invalidateDiscovery();
          const opened: WorkspaceMcpEvent = {
            type: "resources_changed",
            ts: yield* Clock.currentTimeMillis,
          };
          yield* PubSub.publish(eventsPubSub, opened);
          yield* res.stream.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Effect.gen(function* () {
                buffer += chunk;
                const lines = buffer.split("\n");
                buffer = lines.pop() ?? "";
                for (const rawLine of lines) {
                  const line = rawLine.trim();
                  if (!line.startsWith("data:")) continue;
                  if (line.slice(5).trim().includes("notifications/resources/list_changed")) {
                    invalidateDiscovery();
                    const ts = yield* Clock.currentTimeMillis;
                    const event: WorkspaceMcpEvent = { type: "resources_changed", ts };
                    yield* PubSub.publish(eventsPubSub, event);
                  }
                }
              }),
            ),
          );
          return true;
        }).pipe(
          Effect.orElseSucceed(() => {
            cachedSession = null;
            return false;
          }),
          Effect.ensuring(
            Effect.sync(() => {
              upstreamListening = false;
              invalidateDiscovery();
            }),
          ),
        );
        if (!ok && (yield* Ref.get(activeSubscribers)) > 0) {
          yield* Effect.sleep(Duration.seconds(2));
        }
      }
      upstreamFiber = null;
    });

    const ensureUpstreamSse = Effect.gen(function* () {
      if (upstreamFiber !== null) return;
      const cfg = yield* currentEndpointConfig.pipe(Effect.orElseSucceed(() => null));
      if (cfg === null) return;
      upstreamFiber = yield* Effect.forkDetach(upstreamSseLoop);
    });

    // A policy or settings change to the endpoint drops the old session and tells clients to
    // rediscover, without a server restart.
    let lastWorkspaceMcp: ServerSettings["workspaceMcp"] | undefined;
    yield* settingsService.streamChanges.pipe(
      Stream.runForEach((settings) =>
        Effect.gen(function* () {
          const next = settings.workspaceMcp;
          if (Equal.equals(next, lastWorkspaceMcp)) return;
          lastWorkspaceMcp = next;
          cachedSession = null;
          invalidateDiscovery();
          const previous = upstreamFiber;
          upstreamFiber = null;
          if (previous !== null) yield* Fiber.interrupt(previous);
          const changed: WorkspaceMcpEvent = {
            type: "resources_changed",
            ts: yield* Clock.currentTimeMillis,
          };
          yield* PubSub.publish(eventsPubSub, changed);
          if ((yield* Ref.get(activeSubscribers)) > 0) yield* ensureUpstreamSse;
        }),
      ),
      Effect.forkScoped,
    );

    yield* router.add(
      "GET",
      "/api/workspace-mcp-apps/pages",
      Effect.gen(function* () {
        const denied = yield* requireSessionScope(AuthOrchestrationReadScope);
        if (denied !== null) return denied;
        const resolved = yield* Effect.result(currentEndpointConfig);
        if (resolved._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe(
            {
              ...unconfiguredPayload,
              status: {
                ...unconfiguredPayload.status,
                configured: true,
                error: resolved.failure.message,
              },
            },
            { headers: NO_STORE },
          );
        }
        const cfg = resolved.success;
        if (!cfg) {
          return HttpServerResponse.jsonUnsafe(unconfiguredPayload, { headers: NO_STORE });
        }
        const request = yield* HttpServerRequest.HttpServerRequest;
        const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
        const refresh = params.get("refresh") === "1";
        const cache = yield* discoverWorkspaceApps(cfg, refresh);
        return HttpServerResponse.jsonUnsafe(buildWorkspaceAppsPayload(cache), {
          headers: NO_STORE,
        });
      }),
    );

    yield* router.add(
      "GET",
      UI_PATH,
      Effect.gen(function* () {
        const denied = yield* requireSessionScope(AuthOrchestrationReadScope);
        if (denied !== null) return denied;
        const resolved = yield* Effect.result(currentEndpointConfig);
        if (resolved._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe(
            { error: resolved.failure.message },
            { status: 502, headers: NO_STORE },
          );
        }
        const cfg = resolved.success;
        if (!cfg) {
          return HttpServerResponse.jsonUnsafe(
            { error: "Workspace MCP Apps server is not configured" },
            { status: 404, headers: NO_STORE },
          );
        }
        const request = yield* HttpServerRequest.HttpServerRequest;
        const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
        const slug = params.get("slug")?.trim() ?? "";
        if (!slug) {
          return HttpServerResponse.jsonUnsafe(
            { error: "Missing slug" },
            { status: 400, headers: NO_STORE },
          );
        }
        const cache = yield* discoverWorkspaceApps(cfg, false);
        const appEntry = cache.apps.find((entry) => entry.slug === slug);
        if (!appEntry) {
          return HttpServerResponse.jsonUnsafe(
            { error: `Unknown workspace MCP app "${slug}"` },
            { status: 404, headers: NO_STORE },
          );
        }

        const uri = appEntry.uri;
        const result = yield* mcpRequest(cfg, "resources/read", { uri }).pipe(
          Effect.flatMap((res) => {
            const contents = Array.isArray(res.contents) ? res.contents : [];
            const first = contents[0] as
              | { text?: string; _meta?: { ui?: unknown; version?: unknown } }
              | undefined;
            if (!first || typeof first.text !== "string") {
              return Effect.fail(
                new WorkspaceMcpRequestError({
                  message: `No HTML returned by MCP resources/read ${uri}`,
                }),
              );
            }
            const hardened = hardenWorkspaceMcpHtml(first.text, first._meta?.ui);
            if (hardened === null) {
              return Effect.fail(
                new WorkspaceMcpRequestError({
                  message: `MCP app HTML for ${uri} is empty or exceeds size limit`,
                }),
              );
            }
            return Effect.succeed({ html: hardened, version: readResourceVersion(first._meta) });
          }),
          Effect.catch((err) => Effect.succeed({ error: err.message })),
        );

        if ("error" in result) {
          return HttpServerResponse.jsonUnsafe(result, { status: 502, headers: NO_STORE });
        }
        // Cache only what the URL names: the version just read, from the endpoint configured now.
        const requestedVersion = params.get("v");
        const immutable =
          result.version !== undefined &&
          requestedVersion === result.version &&
          params.get("w") === workspaceMcpKey(cfg.mcpUrl) &&
          params.get("r") === UI_DOCUMENT_REVISION;
        return HttpServerResponse.text(result.html, {
          contentType: "text/html; charset=utf-8",
          headers: {
            "cache-control": immutable ? IMMUTABLE : "no-store",
            "content-security-policy": UI_DOCUMENT_SANDBOX,
            "x-content-type-options": "nosniff",
          },
        });
      }),
    );

    yield* router.add(
      "POST",
      "/api/workspace-mcp-apps/call-tool",
      Effect.gen(function* () {
        const denied = yield* requireSessionScope(AuthOrchestrationOperateScope);
        if (denied !== null) return denied;
        const resolved = yield* Effect.result(currentEndpointConfig);
        if (resolved._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe(
            { error: resolved.failure.message },
            { status: 502, headers: NO_STORE },
          );
        }
        const cfg = resolved.success;
        if (!cfg) {
          return HttpServerResponse.jsonUnsafe(
            { error: "Workspace MCP Apps server is not configured" },
            { status: 404, headers: NO_STORE },
          );
        }
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = (yield* request.json.pipe(Effect.orElseSucceed(() => ({})))) as {
          slug?: unknown;
          name?: unknown;
          arguments?: unknown;
          workspace?: unknown;
        };
        // A frame loaded for another endpoint must not reach this one through a shared slug.
        if (body.workspace !== workspaceMcpKey(cfg.mcpUrl)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "The workspace changed. Reload the app." },
            { status: 409, headers: NO_STORE },
          );
        }
        const slug = typeof body.slug === "string" ? body.slug.trim() : "";
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const toolArgs = Predicate.isObject(body.arguments)
          ? (body.arguments as Record<string, unknown>)
          : {};

        if (!slug || !TOOL_NAME_RE.test(name)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "Invalid slug or tool name" },
            { status: 400, headers: NO_STORE },
          );
        }

        const cache = yield* discoverWorkspaceApps(cfg, false);
        if (!cache.discoveredSlugs.includes(slug)) {
          return HttpServerResponse.jsonUnsafe(
            { error: `Unknown workspace MCP app "${slug}"` },
            { status: 403, headers: NO_STORE },
          );
        }

        const outcome = yield* mcpCallWorkspaceTool(cfg, slug, name, toolArgs).pipe(
          Effect.catch((err) =>
            Effect.succeed({
              isError: true,
              content: [{ type: "text", text: err.message }],
            }),
          ),
        );

        return HttpServerResponse.jsonUnsafe(outcome, { headers: NO_STORE });
      }),
    );

    yield* router.add(
      "GET",
      "/api/workspace-mcp-apps/events",
      Effect.gen(function* () {
        const denied = yield* requireSessionScope(AuthOrchestrationReadScope);
        if (denied !== null) return denied;
        const ts = yield* Clock.currentTimeMillis;
        const stream = Stream.unwrap(
          Effect.acquireRelease(
            Effect.gen(function* () {
              // Subscribe before the upstream stream can open, so its catch-up event is not lost.
              const subscription = yield* PubSub.subscribe(eventsPubSub);
              yield* Ref.update(activeSubscribers, (count) => count + 1);
              yield* ensureUpstreamSse;
              const connectedEvent: WorkspaceMcpEvent = { type: "connected", ts };
              return Stream.concat(
                Stream.make(connectedEvent),
                Stream.fromSubscription(subscription),
              );
            }),
            () => Ref.update(activeSubscribers, (count) => Math.max(0, count - 1)),
          ),
        );
        return eventStreamResponse(stream, encodeWorkspaceMcpEvent);
      }),
    );
  }),
);

export const layer = routes.pipe(Layer.provide(SecretResolverLayer.layer));
