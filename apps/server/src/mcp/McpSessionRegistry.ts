import { ThreadId } from "@t3tools/contracts/baseSchemas";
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

export type McpSessionRevocation =
  | { readonly type: "providerSession"; readonly providerSessionId: string }
  | { readonly type: "thread"; readonly threadId: ThreadId }
  | { readonly type: "all" };

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly isProviderSessionLive: (providerSessionId: string) => Effect.Effect<boolean>;
  readonly registerOnRevoke: (
    handler: (revocation: McpSessionRevocation) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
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
  const revokeListeners = new Set<(revocation: McpSessionRevocation) => Effect.Effect<void>>();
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

  const notifyRevoked = (revocation: McpSessionRevocation) =>
    Effect.suspend(() =>
      Effect.forEach(
        Array.from(revokeListeners),
        (handler) =>
          handler(revocation).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("mcp session revoke listener failed", { revocation, cause }),
            ),
          ),
        { discard: true },
      ),
    );

  type ResolveOutcome = {
    readonly scope: McpInvocationContext.McpThreadInvocationScope | undefined;
    readonly expiredProviderSessionId: string | undefined;
  };

  const resolveRecord = (tokenHash: string) =>
    SynchronizedRef.modifyEffect(
      state,
      ({ records }): Effect.Effect<readonly [ResolveOutcome, RegistryState]> =>
        Effect.gen(function* () {
          const record = records.get(tokenHash);
          if (!record || record.expired) {
            return [
              { scope: undefined, expiredProviderSessionId: undefined },
              { records },
            ] as const;
          }
          const alive = yield* currentAliveMark;
          if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
            const next = new Map(records);
            next.set(tokenHash, { ...record, expired: true });
            const providerSessionId = record.scope.thread.providerSessionId;
            const stillLive = Array.from(next.values()).some(
              (entry) =>
                entry.scope.thread.providerSessionId === providerSessionId &&
                !entry.expired &&
                idleMs(entry.lastAlive, alive) <= livenessWindowMs,
            );
            return [
              {
                scope: undefined,
                expiredProviderSessionId: stillLive ? undefined : providerSessionId,
              },
              { records: next },
            ] as const;
          }
          const next = new Map(records);
          next.set(tokenHash, { ...record, lastAlive: latestAliveMark(record.lastAlive, alive) });
          return [
            { scope: record.scope, expiredProviderSessionId: undefined },
            { records: next },
          ] as const;
        }),
    );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    const outcome = yield* resolveRecord(tokenHash);
    if (outcome.expiredProviderSessionId !== undefined) {
      yield* notifyRevoked({
        type: "providerSession",
        providerSessionId: outcome.expiredProviderSessionId,
      });
    }
    return outcome.scope;
  });

  const isProviderSessionLive: McpSessionRegistryShape["isProviderSessionLive"] = Effect.fn(
    "McpSessionRegistry.isProviderSessionLive",
  )(function* (providerSessionId) {
    const [{ records }, alive] = yield* Effect.all([SynchronizedRef.get(state), currentAliveMark]);
    for (const record of records.values()) {
      if (
        record.scope.thread.providerSessionId === providerSessionId &&
        !record.expired &&
        idleMs(record.lastAlive, alive) <= livenessWindowMs
      ) {
        return true;
      }
    }
    return false;
  });

  const registerOnRevoke: McpSessionRegistryShape["registerOnRevoke"] = (handler) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        revokeListeners.add(handler);
      }),
      () =>
        Effect.sync(() => {
          revokeListeners.delete(handler);
        }),
    );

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
          return { records: next };
        }),
      );
    },
  );

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.update(state, ({ records }) => ({
      records: new Map(Array.from(records).filter(([, record]) => !predicate(record))),
    }));

  return McpSessionRegistry.of({
    issue,
    resolve,
    touch,
    isProviderSessionLive,
    registerOnRevoke,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.thread.providerSessionId === providerSessionId);
        yield* notifyRevoked({ type: "providerSession", providerSessionId });
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
      yield* notifyRevoked({ type: "thread", threadId });
    }),
    revokeAll: SynchronizedRef.set(state, { records: new Map() }).pipe(
      Effect.andThen(notifyRevoked({ type: "all" })),
    ),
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
