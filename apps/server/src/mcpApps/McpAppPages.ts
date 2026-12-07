// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  McpAppRequestError,
  mcpServerVariableRecord,
  type McpAppOpenPageInput,
  type McpAppPageOpened,
  type McpAppPageRow,
  type McpAppPagesApp,
  type McpAppPagesState,
  type McpServerConfig,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mcpAppToolResourceUri } from "@t3tools/shared/mcpApp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import { snapshotMcpApp } from "./McpAppSnapshot.ts";

/**
 * The MCP operations one app target may use, already bound to its server. A thread's comes from
 * its provider session; a page's from `McpAppPages`, which refuses hidden apps and other apps' tools.
 */
export interface McpAppSource {
  readonly server: string;
  readonly listTools: Effect.Effect<
    ReadonlyArray<ProviderAdapter.ProviderAdapterV2McpTool>,
    McpAppRequestError
  >;
  readonly callTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapterV2McpCallToolResult, McpAppRequestError>;
  readonly readResource: (
    uri: string,
  ) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, McpAppRequestError>;
}

/**
 * App pages outside threads: the page-bearing tools of the `mcpServers` entry that
 * `mcpAppPages.server` names, over T3's own MCP connection to it.
 */
export class McpAppPages extends Context.Service<
  McpAppPages,
  {
    /** One `tools/list` snapshot plus each visible app's `list_items`. Never fails. */
    readonly list: Effect.Effect<McpAppPagesState>;
    /**
     * Calls the page's tool and snapshots its document. A tool result with `isError` is returned,
     * so the app can show it.
     */
    readonly open: (
      input: McpAppOpenPageInput,
    ) => Effect.Effect<McpAppPageOpened, McpAppRequestError>;
    /** The source `McpAppRequests` runs a page target against. */
    readonly source: (pageTool: string) => Effect.Effect<McpAppSource, McpAppRequestError>;
    /** Whether a page document may still be served: its server is current and its app shown. */
    readonly documentAllowed: (attachmentId: string) => Effect.Effect<boolean>;
  }
>()("t3/mcpApps/McpAppPages") {}

export const PAGE_DOCUMENT_PREFIX = "mcp-app-pages-";

/** Executor's app slug: the tool-name prefix before the first ".". */
const appIdOf = (toolName: string) => {
  const dot = toolName.indexOf(".");
  return dot <= 0 ? toolName : toolName.slice(0, dot);
};
const rowsToolOf = (appId: string) => `${appId}.list_items`;

const shortHash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 12);

/** Names the server and app, so a document stops being served once either changes. */
const pageSegment = (server: PagesServer, appId: string) =>
  `${PAGE_DOCUMENT_PREFIX}${server.key}-${shortHash(appId)}`;

const encodeTool = Schema.encodeSync(McpSchema.Tool);

const visibleToModel = (tool: McpSchema.Tool) => {
  const visibility =
    Predicate.isObject(tool._meta) && Predicate.isObject(tool._meta.ui)
      ? tool._meta.ui.visibility
      : undefined;
  return !Array.isArray(visibility) || visibility.includes("model");
};

/** A tool T3 opens as a page: one with a UI that a host may invoke itself (not app-only). */
const pageUriOf = (tool: McpSchema.Tool) =>
  visibleToModel(tool) ? mcpAppToolResourceUri(tool._meta) : undefined;

const requiresNothing = (schema: unknown) =>
  !Predicate.isObject(schema) || !Array.isArray(schema.required) || schema.required.length === 0;

const toolTitle = (tool: McpSchema.Tool) =>
  tool.title ??
  (Predicate.isObject(tool.annotations) && typeof tool.annotations.title === "string"
    ? tool.annotations.title
    : tool.name.slice(tool.name.indexOf(".") + 1));

const ListItems = Schema.Struct({ items: Schema.Array(Schema.Unknown) });
const ListItem = Schema.Struct({
  id: Schema.Trimmed.check(Schema.isNonEmpty()),
  title: Schema.String,
  subtitle: Schema.optionalKey(Schema.String),
  tool: Schema.String,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeListItems = Schema.decodeUnknownOption(ListItems);
const decodeListItem = Schema.decodeUnknownOption(ListItem);

function pagesFromTools(input: {
  readonly tools: ReadonlyArray<McpSchema.Tool>;
  readonly rowsByApp: ReadonlyMap<string, unknown>;
  readonly hidden: ReadonlySet<string>;
}): ReadonlyArray<McpAppPagesApp> {
  const apps = new Map<string, { pages: Array<McpAppPagesApp["pages"][number]> }>();
  for (const tool of input.tools) {
    const resourceUri = pageUriOf(tool);
    if (resourceUri === undefined) continue;
    const appId = appIdOf(tool.name);
    const app = apps.get(appId) ?? { pages: [] };
    app.pages.push({
      pageTool: tool.name,
      title: toolTitle(tool),
      resourceUri,
      sidebar: requiresNothing(tool.inputSchema),
    });
    apps.set(appId, app);
  }
  return [...apps].map(([id, { pages }]) => {
    const hidden = input.hidden.has(id);
    const pageTools = new Set(pages.map((page) => page.pageTool));
    const listed = Option.getOrUndefined(decodeListItems(input.rowsByApp.get(id)))?.items ?? [];
    const rows = hidden
      ? []
      : listed.flatMap((raw): ReadonlyArray<McpAppPageRow> => {
          const row = Option.getOrUndefined(decodeListItem(raw));
          if (row === undefined) return [];
          // An app names its own tools without the slug Executor gave it at install.
          const pageTool = `${id}.${row.tool}`;
          if (!pageTools.has(pageTool)) return [];
          return [
            {
              id: row.id,
              title: row.title,
              ...(row.subtitle === undefined ? {} : { subtitle: row.subtitle }),
              pageTool,
              arguments: row.arguments,
            },
          ];
        });
    return { id, hidden, pages, rows };
  });
}

interface PagesServer {
  readonly name: string;
  readonly config: McpServerConfig & { readonly transport: { readonly type: "http" } };
  /** Changes with the saved config, so a changed server gets a new connection. */
  readonly fingerprint: string;
  /** Changes with the server's name and address, so its documents stop being served. */
  readonly key: string;
  readonly hidden: ReadonlySet<string>;
}

interface LiveConnection {
  readonly fingerprint: string;
  readonly client: McpClient.McpClient;
  readonly scope: Scope.Closeable;
  /** The OAuth token the connection carries, handed back as refused after a 401. */
  readonly token: string | undefined;
  tools: ReadonlyArray<McpSchema.Tool> | undefined;
}

const reasonOf = (cause: unknown) =>
  McpClientError.isMcpClientError(cause) ? cause.reason : undefined;
const isAuthDenial = (cause: unknown) => {
  const reason = reasonOf(cause);
  return reason?._tag === "HttpError" && (reason.status === 401 || reason.status === 403);
};
const isSessionEnd = (cause: unknown) => reasonOf(cause)?._tag === "ClosedError";
const isSessionExpired = (cause: unknown) => {
  const reason = reasonOf(cause);
  return reason?._tag === "ClosedError" && reason.sessionExpired === true;
};

/** A connection's failure, with the OAuth token it carried, so a refusal can refresh it. */
class ConnectionFailure extends Schema.TaggedError<ConnectionFailure>()(
  "McpAppPagesConnectionFailure",
  { cause: Schema.Defect(), token: Schema.UndefinedOr(Schema.String) },
) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const toCallResult = (
  result: McpSchema.CallToolResult,
): ProviderAdapter.ProviderAdapterV2McpCallToolResult => ({
  content: result.content,
  ...(result.structuredContent === undefined
    ? {}
    : { structuredContent: result.structuredContent }),
  ...(result.isError === undefined ? {} : { isError: result.isError }),
  ...(result._meta === undefined ? {} : { _meta: result._meta }),
});

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const connecting = yield* Semaphore.make(1);
  let live: LiveConnection | undefined;

  const fail = (reason: McpAppRequestError["reason"], cause?: unknown) =>
    new McpAppRequestError({ reason, ...(cause === undefined ? {} : { cause }) });

  const currentServer = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    const name = current?.mcpAppPages.server ?? "";
    const entry = name === "" ? undefined : current?.mcpServers[name];
    if (current === undefined || entry === undefined || entry.transport.type !== "http") {
      return undefined;
    }
    return {
      name,
      config: entry as PagesServer["config"],
      fingerprint: encodeJson([name, entry.transport]),
      key: shortHash(`${name}\u0000${entry.transport.url}`),
      hidden: new Set(current.mcpAppPages.hidden),
    } satisfies PagesServer;
  });

  /** Headers as an agent's request carries them: `${NAME}` expanded, and T3's sign-in if it holds one. */
  const resolveConnection = Effect.fn("McpAppPages.resolveConnection")(function* (
    server: PagesServer,
    refusedToken: string | undefined,
  ) {
    const resolved = { name: server.name, transport: server.config.transport };
    const names = environmentReferenceNames([resolved]);
    const environment = yield* HostProcess.Environment;
    const unset = names.filter((name) => environment[name] === undefined);
    const shell: Partial<Record<string, string>> =
      unset.length === 0 || Option.isNone(spawner)
        ? {}
        : yield* readLoginShellVariables(unset).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            Effect.orElseSucceed(() => ({})),
          );
    const expanded = expandEnvironmentReferences(
      [resolved],
      (name) => environment[name] ?? shell[name],
    );
    const [ready] = expanded.servers;
    if (ready === undefined || ready.transport.type !== "http") {
      return yield* fail(
        "request-failed",
        new Error(`Set ${expanded.missing.join(", ")} for the app server.`),
      );
    }
    const holds = Option.isSome(oauth) ? yield* oauth.value.holdsToken(ready) : false;
    // A refresh it starts must finish and save, or a rotated token could be lost.
    const token =
      holds && Option.isSome(oauth)
        ? yield* oauth.value.accessToken(ready, refusedToken).pipe(Effect.uninterruptible)
        : undefined;
    return {
      url: ready.transport.url,
      headers: {
        ...mcpServerVariableRecord(ready.transport.headers),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      token,
    };
  });

  const close = (connection: LiveConnection) =>
    Effect.suspend(() => {
      if (live === connection) live = undefined;
      return Scope.close(connection.scope, Exit.void);
    });

  const acquire = (server: PagesServer, refusedToken: string | undefined) =>
    connecting.withPermits(1)(
      Effect.gen(function* () {
        if (live !== undefined && live.fingerprint === server.fingerprint) return live;
        if (live !== undefined) yield* close(live);
        const target = yield* resolveConnection(server, refusedToken);
        const scope = yield* Scope.make();
        const client = yield* McpClient.make({ name: "t3-code", version: "1.0.0" }).pipe(
          Effect.provideServiceEffect(
            McpClient.Transport,
            McpClient.http({
              url: target.url,
              protocol: McpProtocol.v2025_11_25,
              headers: target.headers,
            }),
          ),
          Scope.provide(scope),
          Effect.provideService(HttpClient.HttpClient, http),
          // The address and token are the user's; neither goes into traces.
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.onError(() => Scope.close(scope, Exit.void)),
          Effect.mapError((cause) => new ConnectionFailure({ cause, token: target.token })),
        );
        const connection: LiveConnection = {
          fingerprint: server.fingerprint,
          client,
          scope,
          token: target.token,
          tools: undefined,
        };
        live = connection;
        return connection;
      }),
    );

  /**
   * Runs `use` on the server's connection. An expired session, or a refused OAuth token T3 can
   * refresh, rebuilds the connection once; neither ran the request. Any other refusal is final.
   */
  const withConnection = <A>(
    server: PagesServer,
    use: (connection: LiveConnection) => Effect.Effect<A, McpClientError.McpClientError>,
  ): Effect.Effect<A, McpAppRequestError> => {
    const attempt = (
      retried: boolean,
      refusedToken: string | undefined,
    ): Effect.Effect<A, McpAppRequestError> =>
      acquire(server, refusedToken).pipe(
        Effect.flatMap((connection) =>
          use(connection).pipe(
            Effect.catch((cause) =>
              (isSessionEnd(cause) || isAuthDenial(cause) ? close(connection) : Effect.void).pipe(
                Effect.andThen(
                  Effect.fail(new ConnectionFailure({ cause, token: connection.token })),
                ),
              ),
            ),
          ),
        ),
        Effect.catch((error) => {
          if (error._tag === "McpAppRequestError") return Effect.fail(error);
          const denied = isAuthDenial(error.cause);
          if (
            !retried &&
            (isSessionExpired(error.cause) || (denied && error.token !== undefined))
          ) {
            return attempt(true, denied ? error.token : undefined);
          }
          return Effect.fail(fail(denied ? "unauthorized" : "request-failed", error.cause));
        }),
      );
    return attempt(false, undefined);
  };

  const listTools = (connection: LiveConnection) =>
    connection.client.listTools().pipe(
      Effect.tap((tools) =>
        Effect.sync(() => {
          connection.tools = tools;
        }),
      ),
    );

  /** The listed tool, re-listing once when the snapshot lacks it. */
  const findTool = (server: PagesServer, name: string) =>
    withConnection(server, (connection) =>
      Effect.gen(function* () {
        const cached = connection.tools?.find((tool) => tool.name === name);
        if (cached !== undefined) return { tool: cached, tools: connection.tools! };
        const tools = yield* listTools(connection);
        return { tool: tools.find((tool) => tool.name === name), tools };
      }),
    );

  const callTool = (server: PagesServer, tool: McpSchema.Tool, args: Record<string, unknown>) =>
    withConnection(server, (connection) => connection.client.callTool({ tool, arguments: args }));

  /** Each shown app's `list_items` answer; an app whose rows fail just has none. */
  const rowsOf = (server: PagesServer, tools: ReadonlyArray<McpSchema.Tool>) =>
    Effect.forEach(
      [...new Set(tools.map((tool) => appIdOf(tool.name)))].filter(
        (appId) => !server.hidden.has(appId),
      ),
      (appId): Effect.Effect<ReadonlyArray<readonly [string, unknown]>> => {
        const tool = tools.find((candidate) => candidate.name === rowsToolOf(appId));
        if (tool === undefined) return Effect.succeed([]);
        return callTool(server, tool, {}).pipe(
          Effect.map((result) =>
            result.isError === true ? [] : [[appId, result.structuredContent] as const],
          ),
          Effect.catch((cause) =>
            Effect.logWarning("An app's rows could not be listed.", { appId, cause }).pipe(
              Effect.as([]),
            ),
          ),
        );
      },
      { concurrency: 4 },
    ).pipe(Effect.map((entries) => new Map<string, unknown>(entries.flat())));

  const list: McpAppPages["Service"]["list"] = Effect.gen(function* () {
    const server = yield* currentServer;
    if (server === undefined) return { _tag: "off" } as const;
    return yield* withConnection(server, listTools).pipe(
      Effect.flatMap((tools) =>
        rowsOf(server, tools).pipe(
          Effect.map((rowsByApp): McpAppPagesState => ({
            _tag: "ready",
            server: server.name,
            apps: pagesFromTools({ tools, rowsByApp, hidden: server.hidden }),
          })),
        ),
      ),
      Effect.catch((error): Effect.Effect<McpAppPagesState> =>
        Effect.succeed({
          _tag: error.reason === "unauthorized" ? "denied" : "unreachable",
          server: server.name,
          detail: error.cause instanceof Error ? error.cause.message : error.message,
        }),
      ),
    );
  }).pipe(Effect.withSpan("McpAppPages.list"));

  /** The page's server and tool, refusing what pages may not open. */
  const resolvePage = Effect.fn("McpAppPages.resolvePage")(function* (pageTool: string) {
    const server = yield* currentServer;
    if (server === undefined) return yield* fail("pages-off");
    const appId = appIdOf(pageTool);
    if (server.hidden.has(appId)) return yield* fail("app-hidden");
    const { tool, tools } = yield* findTool(server, pageTool);
    const resourceUri = tool === undefined ? undefined : pageUriOf(tool);
    if (tool === undefined || resourceUri === undefined) return yield* fail("not-a-page");
    return { server, appId, tool, tools, resourceUri };
  });

  const open: McpAppPages["Service"]["open"] = Effect.fn("McpAppPages.open")(function* (input) {
    const page = yield* resolvePage(input.pageTool);
    const [contents, result] = yield* Effect.all(
      [
        withConnection(page.server, (connection) =>
          connection.client.readResource({ uri: page.resourceUri }),
        ),
        callTool(page.server, page.tool, input.arguments),
      ],
      { concurrency: 2 },
    );
    const document = yield* snapshotMcpApp({
      attachmentsDir: config.attachmentsDir,
      pageSegment: pageSegment(page.server, page.appId),
      server: page.server.name,
      tool: page.tool.name,
      resourceUri: page.resourceUri,
      contents: contents.contents,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.mapError((cause) => fail("request-failed", cause)),
    );
    if (document === undefined) return yield* fail("unsupported-content");
    return { document, toolCall: { arguments: input.arguments, result: toCallResult(result) } };
  });

  const source: McpAppPages["Service"]["source"] = Effect.fn("McpAppPages.source")(
    function* (pageTool) {
      const { server, appId, tools, resourceUri } = yield* resolvePage(pageTool);
      const inApp = (name: string) => appIdOf(name) === appId;
      const appPageUris = new Set(
        tools.flatMap((tool) => {
          const uri = inApp(tool.name) ? mcpAppToolResourceUri(tool._meta) : undefined;
          return uri === undefined ? [] : [uri];
        }),
      );
      appPageUris.add(resourceUri);
      return {
        server: server.name,
        // RPCs carry the tool as JSON, and McpClient's tools are class instances.
        listTools: Effect.succeed(
          tools.filter((tool) => inApp(tool.name)).map((tool) => encodeTool(tool)),
        ),
        callTool: Effect.fn("McpAppPages.source.callTool")(function* (name, args) {
          if (!inApp(name)) return yield* fail("tool-not-callable");
          const { tool } = yield* findTool(server, name);
          if (tool === undefined) return yield* fail("tool-not-callable");
          return toCallResult(yield* callTool(server, tool, args));
        }),
        readResource: (uri) =>
          appPageUris.has(uri) || uri.startsWith(`ui://${appId}/`)
            ? withConnection(server, (connection) => connection.client.readResource({ uri }))
            : Effect.fail(fail("not-a-page")),
      } satisfies McpAppSource;
    },
  );

  const documentAllowed: McpAppPages["Service"]["documentAllowed"] = (attachmentId) =>
    currentServer.pipe(
      Effect.map((server) => {
        if (server === undefined) return false;
        const prefix = `${PAGE_DOCUMENT_PREFIX}${server.key}-`;
        if (!attachmentId.startsWith(prefix)) return false;
        const appKey = attachmentId.slice(prefix.length, prefix.length + 12);
        return ![...server.hidden].some((appId) => shortHash(appId) === appKey);
      }),
    );

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => (live === undefined ? Effect.void : close(live))),
  );

  return McpAppPages.of({ list, open, source, documentAllowed });
});

export const layer = Layer.effect(McpAppPages, make);
