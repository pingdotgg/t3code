// Agents reach the HTTP MCP servers T3 signed in to through T3's own endpoint,
// /mcp/up/<name>. Provider config holds only that URL and the session's T3 bearer; T3 adds
// the upstream's token on the last hop (McpGatewayHttp).
import type { McpHttpTransport, ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";
import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import { StdioRoutes, type StdioServer } from "./StdioMcp.ts";
import { agentTools, resolveAgentTools } from "./resolveAgentTools.ts";

export const MCP_GATEWAY_PATH_PREFIX = "/mcp/up/";

export interface McpGatewayUpstream {
  readonly name: ResolvedMcpServer["name"];
  readonly transport: McpHttpTransport;
}

/** An HTTP request the gateway is serving, until its response has ended. */
interface OpenRelay {
  readonly name: string;
  /**
   * The configuration that allowed it, `${NAME}` references unexpanded: a renamed variable can
   * still match the expanded value. Undefined until the request is first checked.
   */
  configured: ResolvedMcpServer["transport"] | undefined;
  /** Done once a settings change drops or reconfigures its server. */
  readonly refused: Deferred.Deferred<void>;
}

interface ThreadBinding {
  /** The provider session credential the routed URLs were issued with. */
  readonly credentialId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly stdio: StdioRoutes;
  /** HTTP servers the gateway may sign in to, as configured, secrets materialized. */
  readonly candidates: ReadonlyMap<string, McpGatewayUpstream>;
  /** The subset the session was pointed at the gateway for. */
  readonly routed: ReadonlySet<string>;
  /** Upstream MCP session ids each routed server issued to this credential. */
  readonly sessions: Map<string, Set<string>>;
  /** Routed servers T3 holds no usable grant for, as the relay last found. */
  readonly signInRequired: Set<string>;
  readonly relays: Set<OpenRelay>;
  /** Done once the binding is replaced or revoked; open relays end with it. */
  readonly revoked: Deferred.Deferred<void>;
}

export interface McpGatewayRouteInput {
  readonly enabled: boolean;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly credentialId: string;
  /** T3's own MCP endpoint, `…/mcp`, as the session reaches it. */
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly tools: McpProviderSessionTools;
}

export interface McpGatewayRoute {
  readonly upstream: McpGatewayUpstream;
  /** Completes when the route stops being authorized: revoked, replaced, or refused by settings. */
  readonly ended: Effect.Effect<void>;
  /** False once `ended` has completed. */
  readonly active: Effect.Effect<boolean>;
  /** Holds the request to the configuration first passed here; false once settings hold another. */
  readonly keepsConfiguration: (configured: ResolvedMcpServer["transport"]) => boolean;
  readonly ownsSession: (sessionId: string) => boolean;
  readonly claimSession: (sessionId: string) => void;
  /** Records whether the upstream needs T3 to sign it in again. */
  readonly setSignInRequired: (required: boolean) => void;
  readonly dropSession: (sessionId: string) => void;
}

export class McpGateway extends Context.Service<
  McpGateway,
  {
    /**
     * Records the thread's upstreams and returns its tools with every server T3 holds a sign-in
     * for pointed at the gateway. Off, or for another provider, the tools come back unchanged.
     */
    readonly route: (input: McpGatewayRouteInput) => Effect.Effect<McpProviderSessionTools>;
    /** Command servers join once their adapter knows what environment the agent gives them. */
    readonly stdio: (
      threadId: ThreadId,
      credentialId: string,
    ) => Effect.Effect<StdioRoutes | undefined>;
    /** A server T3 itself signs in to for this thread's gateway sessions on this provider. */
    readonly signInTarget: (
      threadId: ThreadId,
      providerInstanceId: ProviderInstanceId,
      name: string,
    ) => Effect.Effect<McpGatewayUpstream | undefined>;
    /** The route a session credential holds to a server, for one request; undefined refuses it. */
    readonly upstream: (
      scope: McpThreadInvocationScope,
      name: string,
    ) => Effect.Effect<McpGatewayRoute | undefined, never, Scope.Scope>;
    /** Whether the thread's routed server waits on a T3 sign-in. */
    readonly signInRequired: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    /** Whether the thread's current route sends this server through the gateway. */
    readonly routes: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
    /** Ends HTTP relays and stops commands the thread can no longer use; others keep running. */
    readonly policyChanged: (
      settings: ServerSettings,
    ) => Effect.Effect<void, never, ProjectionStore.ProjectionStoreV2>;
    /** Ends open relays to one server, such as after T3 signs out of it; others keep running. */
    readonly serverChanged: (name: string) => Effect.Effect<void>;
    /** Threads whose current route offers this server, routed through T3 or not yet. */
    readonly threadsOffering: (name: string) => Effect.Effect<ReadonlyArray<ThreadId>>;
  }
>()("t3/mcp/McpGateway") {}

const asUpstream = (server: ResolvedMcpServer): McpGatewayUpstream | undefined =>
  server.transport.type === "http" && parseCredentialDestination(server.transport.url) !== undefined
    ? { name: server.name, transport: server.transport }
    : undefined;

/**
 * With the gateway on, every server the provider keeps for itself still loses a client secret
 * from settings: T3 alone decides where that may be sent, whatever the address or sign-in state.
 */
const withoutConfiguredSecret = (server: ResolvedMcpServer): ResolvedMcpServer => {
  if (server.transport.type !== "http" || server.transport.oauth?.clientSecret === undefined) {
    return server;
  }
  const { clientSecret: _secret, ...publicClient } = server.transport.oauth;
  return { name: server.name, transport: { ...server.transport, oauth: publicClient } };
};

const make = Effect.gen(function* () {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const bindings = yield* Ref.make(new Map<ThreadId, ThreadBinding>());
  const serverEpochs = yield* Ref.make(new Map<string, Deferred.Deferred<void>>());
  const serverEpoch = Effect.fnUntraced(function* (name: string) {
    const known = (yield* Ref.get(serverEpochs)).get(name);
    if (known !== undefined) return known;
    const fresh = yield* Deferred.make<void>();
    return yield* Ref.modify(serverEpochs, (current) => {
      const raced = current.get(name);
      return raced !== undefined ? [raced, current] : [fresh, new Map(current).set(name, fresh)];
    });
  });

  const revoke = (binding: ThreadBinding) => {
    binding.stdio.closeWhere(() => true);
    return Deferred.succeed(binding.revoked, undefined);
  };

  /** Removes bindings matching `drop` and ends their relays. */
  const removeWhere = (drop: (threadId: ThreadId, binding: ThreadBinding) => boolean) =>
    Ref.modify(bindings, (map) => {
      const removed: Array<ThreadBinding> = [];
      const next = new Map(map);
      for (const [threadId, binding] of map) {
        if (!drop(threadId, binding)) continue;
        next.delete(threadId);
        removed.push(binding);
      }
      return [removed, removed.length === 0 ? map : next] as const;
    }).pipe(
      Effect.flatMap((removed) =>
        Effect.forEach(removed, revoke, {
          discard: true,
        }),
      ),
    );

  const route = Effect.fn("McpGateway.route")(function* (input: McpGatewayRouteInput) {
    if (!input.enabled) {
      yield* removeWhere((threadId) => threadId === input.threadId);
      return input.tools;
    }
    const candidates = new Map<string, McpGatewayUpstream>();
    const routed = new Set<string>();
    const servers: Array<ResolvedMcpServer> = [];
    for (const server of input.tools.servers) {
      const upstream = asUpstream(server);
      if (upstream === undefined) {
        servers.push(withoutConfiguredSecret(server));
        continue;
      }
      candidates.set(server.name, upstream);
      if (!(yield* oauth.holdsToken(server))) {
        servers.push(withoutConfiguredSecret(server));
        continue;
      }
      routed.add(server.name);
      servers.push({
        name: server.name,
        transport: {
          type: "http",
          url: `${input.endpoint}/up/${server.name}`,
          headers: [{ name: "Authorization", value: input.authorizationHeader, sensitive: true }],
        },
      });
    }
    const freshRevoked = yield* Deferred.make<void>();
    const displaced = yield* Ref.modify(bindings, (map) => {
      const previous = map.get(input.threadId);
      const sameSession =
        previous?.credentialId === input.credentialId &&
        previous.providerInstanceId === input.providerInstanceId;
      if (sameSession && sameUpstreams(previous, candidates, routed))
        return [undefined, map] as const;
      const binding: ThreadBinding = {
        credentialId: input.credentialId,
        providerInstanceId: input.providerInstanceId,
        candidates,
        routed,
        stdio: sameSession ? previous.stdio : new StdioRoutes(),
        sessions: new Map(),
        signInRequired: new Set(),
        relays: new Set(),
        revoked: freshRevoked,
      };
      return [{ previous, sameSession }, new Map(map).set(input.threadId, binding)] as const;
    });
    if (displaced?.previous) {
      // An HTTP sign-in can change mid-query. The CLI still has its original command URLs.
      yield* displaced.sameSession
        ? Deferred.succeed(displaced.previous.revoked, undefined)
        : revoke(displaced.previous);
    }
    return agentTools(servers, input.tools.disabledSkills, input.tools.disabledAgentMcpServers);
  });

  const signInTarget = Effect.fn("McpGateway.signInTarget")(function* (
    threadId: ThreadId,
    providerInstanceId: ProviderInstanceId,
    name: string,
  ) {
    const binding = (yield* Ref.get(bindings)).get(threadId);
    if (binding === undefined || binding.providerInstanceId !== providerInstanceId)
      return undefined;
    return binding.candidates.get(name);
  });

  const upstream = Effect.fn("McpGateway.upstream")(function* (
    scope: McpThreadInvocationScope,
    name: string,
  ) {
    const binding = (yield* Ref.get(bindings)).get(scope.thread.threadId);
    if (binding === undefined) return undefined;
    // A credential the thread has since replaced reaches nothing, even while it still resolves.
    if (binding.credentialId !== scope.thread.providerSessionId) return undefined;
    if (!binding.routed.has(name)) return undefined;
    const target = binding.candidates.get(name);
    if (target === undefined) return undefined;
    const serverEnded = yield* serverEpoch(name);
    const refused = yield* Deferred.make<void>();
    const relay: OpenRelay = { name, configured: undefined, refused };
    yield* Effect.acquireRelease(
      Effect.sync(() => binding.relays.add(relay)),
      () => Effect.sync(() => binding.relays.delete(relay)),
    );
    const sessions = binding.sessions.get(name) ?? new Set<string>();
    binding.sessions.set(name, sessions);
    return {
      upstream: target,
      ended: Effect.raceAll([
        Deferred.await(binding.revoked),
        Deferred.await(refused),
        Deferred.await(serverEnded),
      ]),
      active: Effect.all([
        Deferred.isDone(binding.revoked),
        Deferred.isDone(refused),
        Deferred.isDone(serverEnded),
      ]).pipe(Effect.map((done) => !done.some(Boolean))),
      keepsConfiguration: (configured) =>
        Equal.equals((relay.configured ??= configured), configured),
      ownsSession: (sessionId: string) => sessions.has(sessionId),
      claimSession: (sessionId: string) => void sessions.add(sessionId),
      setSignInRequired: (required: boolean) =>
        void (required ? binding.signInRequired.add(name) : binding.signInRequired.delete(name)),
      dropSession: (sessionId: string) => void sessions.delete(sessionId),
    } satisfies McpGatewayRoute;
  });

  const policyChanged = Effect.fn("McpGateway.policyChanged")(function* (settings: ServerSettings) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    for (const [threadId, { stdio, relays }] of yield* Ref.get(bindings)) {
      if (!stdio.size && !relays.size) continue;
      const thread = yield* projections
        .getThreadShell(threadId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (relays.size) {
        const servers =
          thread && resolveAgentTools(settings, thread.projectId, thread.toolOverrides).servers;
        for (const { name, configured, refused } of relays) {
          const current = servers?.find((server) => server.name === name);
          // One not checked yet meets the new settings before anything is sent.
          const kept = configured === undefined || Equal.equals(configured, current?.transport);
          if (!thread || !kept) yield* Deferred.succeed(refused, undefined);
        }
      }
      if (thread === undefined) {
        // Stop current work. Each new request checks the projection again.
        for (const route of stdio.values()) yield* route.reset;
        continue;
      }
      const refused = (command: StdioServer) => !gatewayStillAllows(settings, thread, command);
      stdio.closeWhere((route) => !route.shared && refused(route));
      // Claude restarts without a route it lost. Other agents keep theirs, so only the process
      // stops: requests are refused until the server is switched on again.
      for (const route of stdio.values()) if (refused(route)) yield* route.reset;
    }
  });

  return McpGateway.of({
    route,
    stdio: Effect.fn("McpGateway.stdio")(function* (threadId, credentialId) {
      const binding = (yield* Ref.get(bindings)).get(threadId);
      return binding?.credentialId === credentialId ? binding.stdio : undefined;
    }),
    signInTarget,
    upstream,
    signInRequired: Effect.fn("McpGateway.signInRequired")(function* (
      threadId: ThreadId,
      name: string,
    ) {
      const binding = (yield* Ref.get(bindings)).get(threadId);
      return binding?.routed.has(name) === true && binding.signInRequired.has(name);
    }),
    routes: Effect.fn("McpGateway.routes")(function* (threadId: ThreadId, name: string) {
      return (yield* Ref.get(bindings)).get(threadId)?.routed.has(name) === true;
    }),
    forgetThread: Effect.fn("McpGateway.forgetThread")(function* (threadId: ThreadId) {
      yield* removeWhere((candidate) => candidate === threadId);
    }),
    revokeCredential: Effect.fn("McpGateway.revokeCredential")(function* (credentialId: string) {
      yield* removeWhere((_, binding) => binding.credentialId === credentialId);
    }),
    policyChanged,
    serverChanged: Effect.fn("McpGateway.serverChanged")(function* (name: string) {
      const ended = yield* Ref.modify(serverEpochs, (current) => {
        const next = new Map(current);
        next.delete(name);
        return [current.get(name), next] as const;
      });
      if (ended !== undefined) yield* Deferred.succeed(ended, undefined);
    }),
    threadsOffering: Effect.fn("McpGateway.threadsOffering")(function* (name: string) {
      return [...(yield* Ref.get(bindings))]
        .filter(([, binding]) => binding.candidates.has(name))
        .map(([threadId]) => threadId);
    }),
  });
});

function sameUpstreams(
  binding: ThreadBinding,
  candidates: ReadonlyMap<string, McpGatewayUpstream>,
  routed: ReadonlySet<string>,
) {
  if (binding.routed.size !== routed.size || binding.candidates.size !== candidates.size) {
    return false;
  }
  for (const name of routed) if (!binding.routed.has(name)) return false;
  for (const [name, upstream] of candidates) {
    const known = binding.candidates.get(name);
    if (known === undefined || JSON.stringify(known) !== JSON.stringify(upstream)) return false;
  }
  return true;
}

export const layer = Layer.effect(McpGateway, make);
