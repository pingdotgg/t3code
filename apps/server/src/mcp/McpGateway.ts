// Labs: agents reach the HTTP MCP servers T3 signed in to through T3's own endpoint,
// /mcp/up/<name>. Provider config holds only that URL and the session's T3 bearer; T3 adds
// the upstream's token on the last hop (McpGatewayHttp).
import {
  type McpHttpTransport,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ThreadId,
} from "@t3tools/contracts";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as McpClientOAuth from "./McpClientOAuth.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";
import { agentTools } from "./resolveAgentTools.ts";

export const MCP_GATEWAY_PATH_PREFIX = "/mcp/up/";
const SIGN_IN_STATUS_WAIT = "10 seconds";

export interface McpGatewayUpstream {
  readonly name: ResolvedMcpServer["name"];
  readonly transport: McpHttpTransport;
}

interface ThreadBinding {
  /** The provider session credential the routed URLs were issued with. */
  readonly credentialId: string;
  readonly providerInstanceId: ProviderInstanceId;
  /** HTTP servers the gateway may sign in to, as configured, secrets materialized. */
  readonly candidates: ReadonlyMap<string, McpGatewayUpstream>;
  /** The subset the session was pointed at the gateway for. */
  readonly routed: ReadonlySet<string>;
  /** Upstream MCP session ids each routed server issued to this credential. */
  readonly sessions: Map<string, Set<string>>;
  /** Routed servers T3 holds no usable grant for, as the relay last found. */
  readonly signInRequired: Set<string>;
  /** Unrouted servers already checked for a sign-in this route. */
  readonly signInChecked: Set<string>;
  /** Checked servers that need a sign-in and whose notice no run has shown yet. */
  readonly signInUnannounced: Set<string>;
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
  /** Completes when the route stops being authorized: revoked, replaced, or settings changed. */
  readonly ended: Effect.Effect<void>;
  /** False once `ended` has completed. */
  readonly active: Effect.Effect<boolean>;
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
    /** A server T3 itself signs in to for this thread's gateway sessions on this provider. */
    readonly signInTarget: (
      threadId: ThreadId,
      providerInstanceId: ProviderInstanceId,
      name: string,
    ) => Effect.Effect<McpGatewayUpstream | undefined>;
    /** The route a session credential holds to a server; undefined refuses the request. */
    readonly upstream: (
      scope: McpThreadInvocationScope,
      name: string,
    ) => Effect.Effect<McpGatewayRoute | undefined>;
    /** Whether the thread's routed server waits on a T3 sign-in. */
    readonly signInRequired: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    /**
     * Servers the thread's route left with the agent, with no configured headers, that ask for an
     * OAuth sign-in T3 holds no grant for, for agents that can't sign in themselves. Each is checked
     * once per route and reported until `signInAnnounced` records its notice.
     */
    readonly unsignedServers: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<string>>;
    readonly signInAnnounced: (threadId: ThreadId, name: string) => Effect.Effect<void>;
    /** Whether the thread's current route sends this server through the gateway. */
    readonly routes: (threadId: ThreadId, name: string) => Effect.Effect<boolean>;
    readonly forgetThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
    /** Ends every open relay so the next request is checked against current settings. */
    readonly policyChanged: Effect.Effect<void>;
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
  const policyEpoch = yield* Ref.make(yield* Deferred.make<void>());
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
        Effect.forEach(removed, (binding) => Deferred.succeed(binding.revoked, undefined), {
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
    const previous = (yield* Ref.get(bindings)).get(input.threadId);
    const same =
      previous !== undefined &&
      previous.credentialId === input.credentialId &&
      previous.providerInstanceId === input.providerInstanceId &&
      sameUpstreams(previous, candidates, routed);
    if (!same) {
      // A changed route ends the old one's relays and its upstream sessions.
      yield* removeWhere((threadId) => threadId === input.threadId);
      const binding: ThreadBinding = {
        credentialId: input.credentialId,
        providerInstanceId: input.providerInstanceId,
        candidates,
        routed,
        sessions: new Map(),
        signInRequired: new Set(),
        signInChecked: new Set(),
        signInUnannounced: new Set(),
        revoked: yield* Deferred.make<void>(),
      };
      yield* Ref.update(bindings, (map) => new Map(map).set(input.threadId, binding));
    }
    return agentTools(servers, input.tools.disabledSkills);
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
    const epoch = yield* Ref.get(policyEpoch);
    const serverEnded = yield* serverEpoch(name);
    const sessions = binding.sessions.get(name) ?? new Set<string>();
    binding.sessions.set(name, sessions);
    return {
      upstream: target,
      ended: Effect.raceAll([
        Deferred.await(binding.revoked),
        Deferred.await(epoch),
        Deferred.await(serverEnded),
      ]),
      active: Effect.all([
        Deferred.isDone(binding.revoked),
        Deferred.isDone(epoch),
        Deferred.isDone(serverEnded),
      ]).pipe(Effect.map((done) => !done.some(Boolean))),
      ownsSession: (sessionId: string) => sessions.has(sessionId),
      claimSession: (sessionId: string) => void sessions.add(sessionId),
      setSignInRequired: (required: boolean) =>
        void (required ? binding.signInRequired.add(name) : binding.signInRequired.delete(name)),
      dropSession: (sessionId: string) => void sessions.delete(sessionId),
    } satisfies McpGatewayRoute;
  });

  const unsignedServers = Effect.fn("McpGateway.unsignedServers")(function* (threadId: ThreadId) {
    const binding = (yield* Ref.get(bindings)).get(threadId);
    if (binding === undefined) return [];
    const unchecked = [...binding.candidates.values()].filter(
      (candidate) =>
        !binding.routed.has(candidate.name) && !binding.signInChecked.has(candidate.name),
    );
    for (const candidate of unchecked) binding.signInChecked.add(candidate.name);
    const found = yield* Effect.forEach(
      unchecked,
      (candidate) =>
        Effect.gen(function* () {
          // Configured headers may already authenticate it; `status` only reads OAuth metadata.
          if (candidate.transport.headers.length > 0) return [];
          // Signed in since the route was made: the session reopens through the gateway.
          if (yield* oauth.holdsToken(candidate)) return [];
          const status = yield* oauth
            .status(candidate)
            .pipe(Effect.timeoutOption(SIGN_IN_STATUS_WAIT), Effect.map(Option.getOrUndefined));
          return status === "signedOut" ? [candidate.name] : [];
        }),
      { concurrency: 4 },
    );
    for (const name of found.flat()) binding.signInUnannounced.add(name);
    return [...binding.signInUnannounced];
  });

  const policyChanged = Effect.gen(function* () {
    const fresh = yield* Deferred.make<void>();
    const ended = yield* Ref.getAndSet(policyEpoch, fresh);
    yield* Deferred.succeed(ended, undefined);
  });

  return McpGateway.of({
    route,
    signInTarget,
    upstream,
    unsignedServers,
    signInAnnounced: Effect.fn("McpGateway.signInAnnounced")(function* (
      threadId: ThreadId,
      name: string,
    ) {
      (yield* Ref.get(bindings)).get(threadId)?.signInUnannounced.delete(name);
    }),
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
