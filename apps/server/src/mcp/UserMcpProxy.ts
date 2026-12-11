import {
  mcpServerVariableRecord,
  type McpServerTransport,
  type ResolvedMcpServer,
  type ThreadId,
} from "@t3tools/contracts";
import {
  type McpProviderSessionConfig,
  withAgentDeviceEnvironment,
} from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveSpawnCommand, SpawnExecutableResolution } from "@t3tools/shared/shell";
import { formatExternalMcpToolName } from "@t3tools/shared/t3McpToolPresentation";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import packageJson from "../../package.json" with { type: "json" };
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as McpGateway from "./McpGateway.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpSignInNotices from "./McpSignInNotices.ts";

export interface UserMcpServerTools {
  readonly server: string;
  readonly instructions: string | undefined;
  readonly tools: ReadonlyArray<McpSchema.Tool>;
}

export interface UserMcpDiscovery {
  readonly servers: ReadonlyArray<UserMcpServerTools>;
  /** One line per server that answered nothing: what is wrong and what to do about it. */
  readonly notes: ReadonlyArray<string>;
}

export interface UserMcpToolCall {
  readonly server: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export class UserMcpProxy extends Context.Service<
  UserMcpProxy,
  {
    /**
     * The tools of every server the caller's session is given now. A server that is signed out,
     * down or slow becomes a note; it never fails or holds back the rest.
     */
    readonly discover: (scope: McpThreadInvocationScope) => Effect.Effect<UserMcpDiscovery>;
    /**
     * Runs one server's tool and returns its result as the server sent it. Anything that stops
     * the call, from a server the session no longer has to a lost connection, is an error result
     * saying what to do next.
     */
    readonly callTool: (
      scope: McpThreadInvocationScope,
      call: UserMcpToolCall,
    ) => Effect.Effect<McpSchema.CallToolResult>;
  }
>()("t3/mcp/UserMcpProxy") {}

export const canProxyExternalMcp = (
  scope: Pick<McpThreadInvocationScope, "toolExposure" | "client">,
): boolean => scope.toolExposure === "deferred-proxy" && scope.client === undefined;

const SEARCH_CONNECT_WAIT = Duration.seconds(10);
const LIST_TOOLS_TIMEOUT = Duration.seconds(6);
const CONNECT_TIMEOUT = Duration.seconds(60);
const CALL_TIMEOUT = Duration.minutes(10);
const IDLE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(10));
const TOOLS_TTL_MS = Duration.toMillis(Duration.minutes(5));
const IDLE_SWEEP_INTERVAL = Duration.minutes(1);
const SESSION_CHANGE_CLOSE_GRACE = Duration.seconds(1);
const PROCESS_FORCE_KILL_GRACE = Duration.seconds(2);
const MAX_NAMED_TOOLS = 40;
const JSON_RPC_METHOD_NOT_FOUND = -32601;

// `McpClient` connects only at the exact version it asks for, so older servers are asked again.
const PROTOCOLS = [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26];

class UserMcpUnavailable extends Schema.TaggedError<UserMcpUnavailable>()("UserMcpUnavailable", {
  reason: Schema.Literals(["sign-in", "unavailable"]),
  detail: Schema.String,
}) {}

type Failure = UserMcpUnavailable | McpClientError.McpClientError;
type TransportFingerprint = Redacted.Redacted<string>;

interface Entry {
  readonly key: string;
  readonly threadId: ThreadId;
  readonly server: string;
  readonly providerSessionId: string;
  readonly fingerprint: TransportFingerprint;
  readonly cwd: string | undefined;
  readonly route: McpGateway.McpGatewayRoute | undefined;
  readonly scope: Scope.Closeable;
  readonly connected: Deferred.Deferred<McpClient.McpClient, UserMcpUnavailable>;
  connecting: Fiber.Fiber<unknown, unknown> | undefined;
  connectWaitElapsed: boolean;
  failed: boolean;
  tools: { readonly at: number; readonly list: ReadonlyArray<McpSchema.Tool> } | undefined;
  busy: number;
  lastUsedAt: number;
}

type AcquireResult =
  | { readonly _tag: "ready"; readonly entry: Entry }
  | { readonly _tag: "unauthorized" }
  | { readonly _tag: "server_not_enabled"; readonly servers: ReadonlyArray<string> };

const keyOf = (threadId: ThreadId, server: string) => `${threadId}\n${server}`;
const fingerprintOf = (transport: McpServerTransport): TransportFingerprint =>
  Redacted.make(JSON.stringify(transport));
const sameFingerprint = (
  left: TransportFingerprint,
  right: TransportFingerprint | undefined,
): boolean => right !== undefined && Redacted.value(left) === Redacted.value(right);

const closed = new UserMcpUnavailable({ reason: "unavailable", detail: "its connection closed" });

const unavailable = (error: Failure): UserMcpUnavailable => {
  if (error._tag === "UserMcpUnavailable") return error;
  const reason = error.reason;
  if (reason._tag === "HttpError") {
    if (reason.status === 401) {
      return new UserMcpUnavailable({ reason: "sign-in", detail: error.message });
    }
    if (reason.status >= 300 && reason.status < 400) {
      return new UserMcpUnavailable({
        reason: "unavailable",
        detail: `it answered with a redirect (HTTP ${reason.status}), which is refused`,
      });
    }
  }
  return new UserMcpUnavailable({ reason: "unavailable", detail: error.message });
};

const speaksAnotherVersion = (error: McpClientError.McpClientError) => {
  const reason = error.reason;
  if (reason._tag === "UnsupportedError") return true;
  if (reason._tag === "HttpError") {
    return (
      reason.status === 400 || reason.code === McpSchema.UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE
    );
  }
  if (reason._tag === "ProtocolError") {
    return (
      reason.code === McpSchema.UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE ||
      (reason.description?.toLowerCase().includes("protocol") ?? false)
    );
  }
  return false;
};

const shouldEvictOnError = (entry: Entry, error: McpClientError.McpClientError): boolean => {
  const tag = error.reason._tag;
  if (tag === "TransportError" || tag === "ClosedError" || tag === "HttpError") return true;
  return tag === "TimeoutError" && entry.busy <= 1;
};

const isUnknownToolProtocolError = (reason: McpClientError.ProtocolError) => {
  if (reason.code === JSON_RPC_METHOD_NOT_FOUND) return true;
  const description = reason.description?.toLowerCase() ?? "";
  return (
    reason.code === McpSchema.INVALID_PARAMS_ERROR_CODE &&
    (description.includes("unknown tool") || description.includes("not found"))
  );
};

const isInvalidParamsProtocolError = (reason: McpClientError.ProtocolError) =>
  reason.code === McpSchema.INVALID_PARAMS_ERROR_CODE && !isUnknownToolProtocolError(reason);

const shouldEvictOnConnectFailure = (cause: Cause.Cause<UserMcpUnavailable>): boolean =>
  !Cause.hasInterruptsOnly(cause);

const isStaleForSession = (
  entry: Entry,
  session: McpProviderSessionConfig | undefined,
): boolean => {
  if (session === undefined || entry.providerSessionId !== session.providerSessionId) return true;
  const server = session.tools?.servers.find((candidate) => candidate.name === entry.server);
  return (
    server === undefined || !sameFingerprint(entry.fingerprint, fingerprintOf(server.transport))
  );
};

const refuseRedirects = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(
    client,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

const untraced = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(client, (effect) =>
    effect.pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    ),
  );

const errorResult = (text: string) =>
  new McpSchema.CallToolResult({ isError: true, content: [{ type: "text", text }] });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const make = Effect.fn("UserMcpProxy.make")(function* () {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
  const notices = yield* Effect.serviceOption(McpSignInNotices.McpSignInNotices);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const serviceScope = yield* Effect.scope;
  const lock = yield* KeyedLock.make<string>();
  const pool = new Map<string, Entry>();
  const safeHttp = untraced(refuseRedirects(http));

  const workingDirectory = Effect.fn("UserMcpProxy.workingDirectory")(
    function* (threadId: ThreadId) {
      if (Option.isNone(projections)) return undefined;
      const thread = yield* projections.value.getThreadShell(threadId);
      if (thread === null) return undefined;
      if (thread.worktreePath !== null) return thread.worktreePath;
      if (Option.isNone(projects)) return undefined;
      const project = yield* projects.value.getById(thread.projectId);
      return Option.getOrUndefined(project)?.workspaceRoot;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
  );

  const resolveOnServerPath = (command: string, environment: Record<string, string | undefined>) =>
    Effect.promise(async () => {
      try {
        return (await resolveExecutable(command, hostPlatform, environment)) ?? command;
      } catch {
        return command;
      }
    });

  const transport = Effect.fnUntraced(function* (
    session: McpProviderSessionConfig,
    server: ResolvedMcpServer,
    cwd: string | undefined,
    protocol: (typeof PROTOCOLS)[number],
  ) {
    if (server.transport.type === "http") {
      return yield* McpClient.http({
        url: server.transport.url,
        protocol,
        headers: mcpServerVariableRecord(server.transport.headers),
      }).pipe(Effect.provideService(HttpClient.HttpClient, safeHttp));
    }
    const environment: Record<string, string | undefined> = {
      ...withAgentDeviceEnvironment(hostEnvironment, session),
      ...mcpServerVariableRecord(server.transport.env),
      T3CODE_THREAD_ID: session.threadId,
    };
    const { command, args } = server.transport;
    const resolved = yield* resolveSpawnCommand(command, args, {
      env: environment,
      extendEnv: false,
    }).pipe(
      Effect.provideService(HostProcess.Platform, hostPlatform),
      Effect.provideService(HostProcess.Environment, hostEnvironment),
      Effect.provideService(SpawnExecutableResolution, resolveExecutable),
    );
    const executable =
      hostPlatform === "win32" || resolved.shell
        ? resolved.command
        : yield* resolveOnServerPath(resolved.command, environment);
    return yield* McpClient.stdio({
      protocol,
      command: ChildProcess.make(executable, [...resolved.args], {
        env: environment,
        extendEnv: false,
        shell: resolved.shell,
        forceKillAfter: PROCESS_FORCE_KILL_GRACE,
        ...(cwd === undefined ? {} : { cwd }),
      }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  const connect = Effect.fn("UserMcpProxy.connect")(function* (
    session: McpProviderSessionConfig,
    server: ResolvedMcpServer,
    cwd: string | undefined,
    scope: Scope.Scope,
  ) {
    let last: McpClientError.McpClientError | undefined;
    for (const protocol of PROTOCOLS) {
      const attempt = yield* Scope.fork(scope);
      const client = yield* McpClient.make({
        name: "t3-code",
        version: packageJson.version,
        timeout: CONNECT_TIMEOUT,
      }).pipe(
        Effect.provideServiceEffect(McpClient.Transport, transport(session, server, cwd, protocol)),
        Scope.provide(attempt),
        Effect.result,
      );
      if (Result.isSuccess(client)) return client.success;
      yield* Scope.close(attempt, Exit.void);
      last = client.failure;
      if (!speaksAnotherVersion(client.failure)) break;
    }
    return yield* unavailable(last ?? closed);
  });

  const disposeLocked = Effect.fnUntraced(function* (entry: Entry) {
    entry.failed = true;
    if (pool.get(entry.key) === entry) pool.delete(entry.key);
    yield* Deferred.fail(entry.connected, closed);
    if (entry.connecting !== undefined) {
      yield* Fiber.interrupt(entry.connecting);
    }
    yield* Scope.close(entry.scope, Exit.void);
  });

  const evict = (entry: Entry) => lock.withLock(entry.key, disposeLocked(entry));

  const evictWhere = (matches: (entry: Entry) => boolean) =>
    Effect.forEach(
      [...pool.values()].filter(matches),
      (entry) =>
        lock.withLock(
          entry.key,
          Effect.suspend(() =>
            pool.get(entry.key) === entry && matches(entry) ? disposeLocked(entry) : Effect.void,
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );

  const startConnecting = (
    entry: Entry,
    session: McpProviderSessionConfig,
    server: ResolvedMcpServer,
  ) =>
    connect(session, server, entry.cwd, entry.scope).pipe(
      Effect.matchCauseEffect({
        onSuccess: (client) => Deferred.succeed(entry.connected, client),
        onFailure: (cause) =>
          Effect.sync(() => void (entry.failed = true)).pipe(
            Effect.andThen(
              Deferred.fail(
                entry.connected,
                Option.getOrElse(Cause.findErrorOption(cause), () => closed),
              ),
            ),
            Effect.andThen(
              shouldEvictOnConnectFailure(cause)
                ? Effect.forkIn(serviceScope)(evict(entry)).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
      }),
      Effect.forkIn(serviceScope),
    );

  const openLocked = Effect.fnUntraced(function* (
    scope: McpThreadInvocationScope,
    session: McpProviderSessionConfig,
    server: ResolvedMcpServer,
    cwd: string | undefined,
  ) {
    const gatewayRouted =
      server.transport.type === "http" &&
      server.transport.url === `${session.endpoint}/up/${server.name}`;
    const route =
      gatewayRouted && Option.isSome(gateway)
        ? yield* gateway.value.upstream(scope, server.name)
        : undefined;
    const entryScope = yield* Scope.make();
    const entry: Entry = {
      key: keyOf(session.threadId, server.name),
      threadId: session.threadId,
      server: server.name,
      providerSessionId: session.providerSessionId,
      fingerprint: fingerprintOf(server.transport),
      cwd,
      route,
      scope: entryScope,
      connected: yield* Deferred.make<McpClient.McpClient, UserMcpUnavailable>(),
      connecting: undefined,
      connectWaitElapsed: false,
      failed: false,
      tools: undefined,
      busy: 0,
      lastUsedAt: yield* Clock.currentTimeMillis,
    };
    if (gatewayRouted && Option.isSome(gateway) && route === undefined) {
      entry.failed = true;
      yield* Deferred.fail(
        entry.connected,
        new UserMcpUnavailable({
          reason: "unavailable",
          detail: "T3 no longer routes it for this thread",
        }),
      );
      yield* Scope.close(entryScope, Exit.void);
      return entry;
    }
    if (route !== undefined) {
      yield* route.ended.pipe(
        Effect.andThen(Effect.forkIn(serviceScope)(evict(entry))),
        Effect.forkIn(entryScope, { startImmediately: true }),
      );
    }
    entry.connecting = yield* startConnecting(entry, session, server);
    return entry;
  });

  const authorized = Effect.fnUntraced(function* (scope: McpThreadInvocationScope) {
    if (!canProxyExternalMcp(scope)) return undefined;
    const session = yield* sessions.read(scope.thread.threadId);
    return session !== undefined &&
      session.threadId === scope.thread.threadId &&
      session.providerSessionId === scope.thread.providerSessionId &&
      session.providerInstanceId === scope.thread.providerInstanceId
      ? session
      : undefined;
  });

  const stillOwnsServer = Effect.fnUntraced(function* (
    scope: McpThreadInvocationScope,
    entry: Entry,
  ) {
    const current = yield* authorized(scope);
    if (isStaleForSession(entry, current)) return false;
    return entry.route === undefined ? true : yield* entry.route.active;
  });

  const acquire = (scope: McpThreadInvocationScope, name: string): Effect.Effect<AcquireResult> =>
    lock.withLock(
      keyOf(scope.thread.threadId, name),
      Effect.gen(function* (): Effect.fn.Return<AcquireResult> {
        const session = yield* authorized(scope);
        if (session === undefined) return { _tag: "unauthorized" };
        const servers = session.tools?.servers ?? [];
        const server = servers.find((candidate) => candidate.name === name);
        if (server === undefined) {
          return {
            _tag: "server_not_enabled",
            servers: servers.map((candidate) => candidate.name),
          };
        }
        const cwd =
          server.transport.type === "stdio" ? yield* workingDirectory(session.threadId) : undefined;
        const existing = pool.get(keyOf(session.threadId, name));
        if (
          existing !== undefined &&
          !existing.failed &&
          existing.providerSessionId === session.providerSessionId &&
          existing.cwd === cwd &&
          sameFingerprint(existing.fingerprint, fingerprintOf(server.transport)) &&
          (existing.route === undefined || (yield* existing.route.active))
        ) {
          return { _tag: "ready", entry: existing };
        }
        if (existing !== undefined) yield* disposeLocked(existing);
        const entry = yield* openLocked(scope, session, server, cwd);
        if (!entry.failed) pool.set(entry.key, entry);
        return { _tag: "ready", entry };
      }),
    );

  const pinWhileBusy = <A, E>(entry: Entry, work: () => Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.acquireUseRelease(
      Effect.sync(() => void (entry.busy += 1)),
      work,
      () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            entry.busy -= 1;
            entry.lastUsedAt = now;
          }),
        ),
    );

  const withConnectedClient = <A>(
    entry: Entry,
    work: (client: McpClient.McpClient) => Effect.Effect<A, Failure>,
  ): Effect.Effect<A, Failure> =>
    pinWhileBusy(entry, () =>
      Deferred.await(entry.connected).pipe(
        Effect.flatMap(work),
        Effect.tapError((error) =>
          error._tag === "McpClientError" && shouldEvictOnError(entry, error)
            ? evict(entry)
            : Effect.void,
        ),
      ),
    );

  const toolsOf = Effect.fnUntraced(function* (
    entry: Entry,
    client: McpClient.McpClient,
    options?: { readonly refresh?: boolean },
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (
      options?.refresh !== true &&
      entry.tools !== undefined &&
      now - entry.tools.at < TOOLS_TTL_MS
    ) {
      return entry.tools.list;
    }
    const list = yield* client.listTools({ timeout: LIST_TOOLS_TIMEOUT });
    entry.tools = { at: now, list };
    return list;
  });

  const gatewayCanSignIn = (scope: McpThreadInvocationScope, server: string) =>
    Option.isNone(gateway)
      ? Effect.succeed(false)
      : gateway.value
          .signInTarget(scope.thread.threadId, scope.thread.providerInstanceId, server)
          .pipe(Effect.map((target) => target !== undefined));

  const reportUnavailable = Effect.fnUntraced(function* (
    scope: McpThreadInvocationScope,
    server: string,
    failure: UserMcpUnavailable,
  ) {
    if (failure.reason !== "sign-in") return `${server} is unavailable: ${failure.detail}.`;
    if (!(yield* gatewayCanSignIn(scope, server))) {
      return `${server} needs a sign-in. Ask the user to turn on Settings → Labs → MCP gateway so T3 Code can sign in to it, or to add its credentials as a header in Settings → Tools.`;
    }
    if (Option.isSome(notices)) yield* notices.value.announce(scope.thread.threadId, server);
    return `${server} needs a sign-in. T3 Code showed the user a Sign in card in this thread; try again once they have signed in.`;
  });

  const discoverServer = Effect.fnUntraced(function* (
    scope: McpThreadInvocationScope,
    server: string,
  ) {
    const acquired = yield* acquire(scope, server);
    if (acquired._tag !== "ready") return {};
    const { entry } = acquired;
    return yield* pinWhileBusy(entry, () =>
      Effect.gen(function* () {
        const connected = entry.connectWaitElapsed
          ? yield* Deferred.poll(entry.connected).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.succeed(Result.succeed(Option.none<McpClient.McpClient>())),
                  onSome: (done) => done.pipe(Effect.asSome, Effect.result),
                }),
              ),
            )
          : yield* Deferred.await(entry.connected).pipe(
              Effect.timeoutOption(SEARCH_CONNECT_WAIT),
              Effect.result,
            );
        if (Result.isFailure(connected)) {
          return { note: yield* reportUnavailable(scope, server, connected.failure) };
        }
        if (Option.isNone(connected.success)) {
          entry.connectWaitElapsed = true;
          return { note: `${server} is still starting. Search again in a moment.` };
        }
        const client = connected.success.value;
        const listed = yield* toolsOf(entry, client).pipe(
          Effect.tapError((error) =>
            shouldEvictOnError(entry, error) ? evict(entry) : Effect.void,
          ),
          Effect.result,
        );
        if (Result.isFailure(listed)) {
          return { note: yield* reportUnavailable(scope, server, unavailable(listed.failure)) };
        }
        return {
          tools: {
            server,
            instructions: client.instructions,
            tools: listed.success,
          } satisfies UserMcpServerTools,
        };
      }),
    );
  });

  const discover = Effect.fn("UserMcpProxy.discover")(function* (scope: McpThreadInvocationScope) {
    const session = yield* authorized(scope);
    if (session === undefined) return { servers: [], notes: [] };
    const results: ReadonlyArray<{
      readonly tools?: UserMcpServerTools;
      readonly note?: string;
    }> = yield* Effect.forEach(
      session.tools?.servers ?? [],
      (server) => discoverServer(scope, server.name),
      { concurrency: "unbounded" },
    );
    return {
      servers: results.flatMap((result) => (result.tools === undefined ? [] : [result.tools])),
      notes: results.flatMap((result) => (result.note === undefined ? [] : [result.note])),
    };
  });

  const callTool = Effect.fn("UserMcpProxy.callTool")(function* (
    scope: McpThreadInvocationScope,
    call: UserMcpToolCall,
  ) {
    if (call.tool.length === 0) {
      return errorResult("External tool name must be '<server>/<tool>'.");
    }
    const acquired = yield* acquire(scope, call.server);
    if (acquired._tag === "unauthorized") {
      return errorResult(
        "External MCP tools are only available to this thread's current agent session.",
      );
    }
    if (acquired._tag === "server_not_enabled") {
      return errorResult(
        `No MCP server named "${call.server}" is enabled for this thread. ${
          acquired.servers.length === 0
            ? "It has no external MCP servers."
            : `Its servers: ${acquired.servers.join(", ")}. Find their tools with tool_search.`
        }`,
      );
    }
    const { entry } = acquired;
    return yield* withConnectedClient(entry, (client) =>
      Effect.gen(function* () {
        const named = (tools: ReadonlyArray<McpSchema.Tool>) =>
          tools.find((candidate) => candidate.name === call.tool);
        let tools = yield* toolsOf(entry, client);
        if (named(tools) === undefined) tools = yield* toolsOf(entry, client, { refresh: true });
        const tool = named(tools);
        if (tool === undefined) {
          const names = tools.slice(0, MAX_NAMED_TOOLS).map((candidate) => candidate.name);
          return errorResult(
            `${call.server} has no tool named "${call.tool}". Its tools: ${names.join(", ")}${
              tools.length > names.length ? ", …" : ""
            }. Call them as ${formatExternalMcpToolName(call.server, "<tool>")}.`,
          );
        }
        if (!(yield* stillOwnsServer(scope, entry))) {
          yield* evict(entry);
          return errorResult(
            `${call.server} changed or is no longer available for this thread. Search again with tool_search.`,
          );
        }
        return yield* client
          .callTool({ tool, arguments: { ...call.arguments } }, { timeout: CALL_TIMEOUT })
          .pipe(
            Effect.catchReason("McpClientError", "ProtocolError", (reason) => {
              if (isUnknownToolProtocolError(reason)) {
                entry.tools = undefined;
                return Effect.succeed(
                  errorResult(
                    `${call.server} has no tool named "${call.tool}" (${reason.message}). Run tool_search with query "${call.server}" to refresh its tools.`,
                  ),
                );
              }
              if (isInvalidParamsProtocolError(reason)) {
                return Effect.succeed(
                  errorResult(
                    `${reason.message}\nExpected inputSchema: ${encodeJson(tool.inputSchema)}`,
                  ),
                );
              }
              return Effect.succeed(
                errorResult(`${call.server} could not run ${call.tool}: ${reason.message}.`),
              );
            }),
          );
      }),
    ).pipe(
      Effect.catch((failure) =>
        failure._tag === "McpClientError" && failure.reason._tag !== "HttpError"
          ? Effect.succeed(
              errorResult(
                failure.reason._tag === "TimeoutError"
                  ? `${formatExternalMcpToolName(call.server, call.tool)} timed out (${failure.message}). Call again if needed; check first whether the call already took effect.`
                  : failure.reason._tag === "TransportError" ||
                      failure.reason._tag === "ClosedError"
                    ? `The connection to ${call.server} was lost (${failure.message}). Call again to reconnect; check first whether the call already took effect.`
                    : `${call.server} could not run ${call.tool}: ${failure.message}.`,
              ),
            )
          : reportUnavailable(scope, call.server, unavailable(failure)).pipe(
              Effect.map(errorResult),
            ),
      ),
    );
  });

  const evictWithinGrace = (matches: (entry: Entry) => boolean) =>
    evictWhere(matches).pipe(
      Effect.forkIn(serviceScope),
      Effect.flatMap((fiber) =>
        Fiber.join(fiber).pipe(Effect.timeoutOption(SESSION_CHANGE_CLOSE_GRACE)),
      ),
      Effect.asVoid,
    );

  yield* sessions.onChange((threadId) =>
    sessions
      .read(threadId)
      .pipe(
        Effect.flatMap((session) =>
          evictWithinGrace(
            (entry) => entry.threadId === threadId && isStaleForSession(entry, session),
          ),
        ),
      ),
  );

  yield* Effect.sleep(IDLE_SWEEP_INTERVAL).pipe(
    Effect.andThen(Clock.currentTimeMillis),
    Effect.flatMap((now) =>
      evictWhere((entry) => entry.busy === 0 && now - entry.lastUsedAt >= IDLE_TIMEOUT_MS),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* Effect.addFinalizer(() => evictWhere(() => true));

  return UserMcpProxy.of({ discover, callTool });
});

export const layer = Layer.effect(UserMcpProxy, make()).pipe(Layer.provide(FetchHttpClient.layer));
