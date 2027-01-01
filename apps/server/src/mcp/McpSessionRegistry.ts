import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { routineSpan } from "@t3tools/shared/observability";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** False omits the preview capability wherever the token is honored. Defaults to full access. */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRevocation {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
  /** Whether a credential for `providerSessionId` is currently live (issued, not expired or revoked). */
  readonly isProviderSessionLive: (providerSessionId: string) => boolean;
  /** Runs when credentials expire or are revoked so holders can release dead session locks. */
  readonly registerOnRevoke: (
    handler: (revoked: ReadonlyArray<McpSessionRevocation>) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("t3/mcp/McpSessionRegistry") {}

interface AliveMark {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

interface CredentialRecord {
  readonly tokenHash: string;
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  readonly expired: boolean;
}

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
}

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records until explicit revocation: a trusted provider turn can
 * refresh the token its subprocess still holds; MCP requests cannot.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const latestAliveMark = (previous: AliveMark, next: AliveMark): AliveMark => ({
  wallMs: next.wallMs,
  monotonicMs: Math.max(previous.monotonicMs, next.monotonicMs),
});

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const state = yield* SynchronizedRef.make<RegistryState>({ records: new Map() });
  const liveProviderSessionIds = new Set<string>();
  const onRevokeHandlers = new Set<
    (revoked: ReadonlyArray<McpSessionRevocation>) => Effect.Effect<void>
  >();
  const syncLiveProviderSessionIds = (records: ReadonlyMap<string, CredentialRecord>) => {
    liveProviderSessionIds.clear();
    for (const record of records.values()) {
      if (!record.expired) liveProviderSessionIds.add(record.scope.thread.providerSessionId);
    }
  };
  const notifyRevoked = (revoked: ReadonlyArray<McpSessionRevocation>): Effect.Effect<void> =>
    revoked.length === 0
      ? Effect.void
      : Effect.forEach([...onRevokeHandlers], (handler) => handler(revoked).pipe(Effect.ignore), {
          discard: true,
        });
  const { now } = options;
  const currentAliveMark: Effect.Effect<AliveMark> = now
    ? Effect.sync(() => {
        const timestamp = now();
        return { wallMs: timestamp, monotonicMs: timestamp };
      })
    : Effect.all({
        wallMs: Clock.currentTimeMillis,
        monotonicMs: Clock.monotonicTimeNanos.pipe(
          Effect.map((nanos) => Number(nanos / 1_000_000n)),
        ),
      });
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";

  const hashToken = (token: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const browserToolsAvailable = request.browserToolsAvailable ?? true;
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
          subagent: request.subagent === true,
        },
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>([
          "orchestration",
          "worktree",
          "pull-requests",
          "issues",
          ...(request.capabilities ?? (browserToolsAvailable ? (["preview"] as const) : [])),
        ]),
        issuedAt: issuedAlive.wallMs,
      };
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(records);
        next.set(tokenHash, { tokenHash, scope, lastAlive: issuedAlive, expired: false });
        syncLiveProviderSessionIds(next);
        return { records: next };
      });
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable: scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    type ResolveOutcome = {
      readonly resolved: McpInvocationContext.McpThreadInvocationScope | undefined;
      readonly expiredRevocation: McpSessionRevocation | undefined;
    };
    const { resolved, expiredRevocation } = yield* SynchronizedRef.modifyEffect(
      state,
      ({ records }): Effect.Effect<readonly [ResolveOutcome, RegistryState]> =>
        Effect.gen(function* () {
          const record = records.get(tokenHash);
          if (!record || record.expired) {
            return [{ resolved: undefined, expiredRevocation: undefined }, { records }] as const;
          }
          const alive = yield* currentAliveMark;
          if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
            const next = new Map(records);
            next.set(tokenHash, { ...record, expired: true });
            syncLiveProviderSessionIds(next);
            const expiredRevocation: McpSessionRevocation | undefined = liveProviderSessionIds.has(
              record.scope.thread.providerSessionId,
            )
              ? undefined
              : {
                  environmentId: record.scope.environmentId,
                  threadId: record.scope.thread.threadId,
                  providerSessionId: record.scope.thread.providerSessionId,
                };
            return [{ resolved: undefined, expiredRevocation }, { records: next }] as const;
          }
          const next = new Map(records);
          next.set(tokenHash, { ...record, lastAlive: latestAliveMark(record.lastAlive, alive) });
          return [
            { resolved: record.scope, expiredRevocation: undefined },
            { records: next },
          ] as const;
        }),
    );
    if (expiredRevocation !== undefined) {
      yield* notifyRevoked([expiredRevocation]);
    }
    return resolved;
  });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      yield* SynchronizedRef.updateEffect(state, ({ records }) =>
        Effect.gen(function* () {
          const alive = yield* currentAliveMark;
          const next = new Map(records);
          for (const [tokenHash, record] of records) {
            if (record.scope.thread.threadId === threadId) {
              next.set(tokenHash, {
                ...record,
                lastAlive: latestAliveMark(record.lastAlive, alive),
                expired: false,
              });
            }
          }
          syncLiveProviderSessionIds(next);
          return { records: next };
        }),
      );
    },
  );

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.modify(state, ({ records }) => {
      const next = new Map<string, CredentialRecord>();
      const removed: McpSessionRevocation[] = [];
      for (const [tokenHash, record] of records) {
        if (predicate(record)) {
          removed.push({
            environmentId: record.scope.environmentId,
            threadId: record.scope.thread.threadId,
            providerSessionId: record.scope.thread.providerSessionId,
          });
        } else {
          next.set(tokenHash, record);
        }
      }
      syncLiveProviderSessionIds(next);
      return [
        removed.filter((entry) => !liveProviderSessionIds.has(entry.providerSessionId)),
        { records: next },
      ] as const;
    }).pipe(Effect.flatMap(notifyRevoked));

  const registerOnRevoke: McpSessionRegistryShape["registerOnRevoke"] = (handler) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        onRevokeHandlers.add(handler);
      }),
      () =>
        Effect.sync(() => {
          onRevokeHandlers.delete(handler);
        }),
    ).pipe(Effect.asVoid);

  return McpSessionRegistry.of({
    issue,
    resolve,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.thread.providerSessionId === providerSessionId);
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
    }),
    revokeAll: revokeWhere(() => true),
    isProviderSessionLive: (providerSessionId) => liveProviderSessionIds.has(providerSessionId),
    registerOnRevoke,
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeWithOptions().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;

export const __testing = {
  make: makeWithOptions,
};
