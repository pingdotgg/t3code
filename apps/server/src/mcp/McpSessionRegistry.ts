// @effect-diagnostics-next-line nodeBuiltinImport:off -- Fingerprint accepted UI messages without retaining their contents.
import * as NodeCrypto from "node:crypto";
import {
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type RunId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ComputerUse from "../computerUse/ComputerUseService.ts";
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
  readonly computerUseEligible?: boolean;
}

type LocalMessage = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "threadId" | "text" | "context" | "attachments"
>;
const messageFingerprint = (message: LocalMessage) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        message.threadId,
        message.id,
        message.text,
        message.context,
        message.attachments,
      ]),
    )
    .digest("hex");

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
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
  readonly computerUse?: {
    readonly recordLocalTurn: (runId: RunId, message: LocalMessage) => Effect.Effect<void>;
    readonly clearLocalTurns: (threadId: ThreadId) => Effect.Effect<void>;
    readonly hasLocalTurn: (runId: RunId) => boolean;
    readonly isLocalTurn: (runId: RunId, message: LocalMessage) => boolean;
    readonly isCurrent: (scope: McpInvocationContext.McpInvocationScope) => boolean;
  };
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
  const computerUse = Option.getOrUndefined(
    yield* Effect.serviceOption(ComputerUse.ComputerUseService),
  );
  const localTurns = new Map<RunId, { threadId: ThreadId; fingerprint: string }>();
  const revokeComputerUse = (scope: McpInvocationContext.McpThreadInvocationScope) =>
    computerUse && scope.thread.computerUseEligible === true
      ? computerUse
          .revokeSession(scope.thread.providerSessionId)
          .pipe(Effect.ignore, Effect.withTracerEnabled(false))
      : Effect.void;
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
          ...(request.computerUseEligible && !request.subagent
            ? { computerUseEligible: true }
            : {}),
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

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    const alive = yield* currentAliveMark;
    const result = yield* SynchronizedRef.modify(
      state,
      ({
        records,
      }): [
        {
          scope?: McpInvocationContext.McpThreadInvocationScope;
          expired?: McpInvocationContext.McpThreadInvocationScope;
        },
        RegistryState,
      ] => {
        const record = records.get(tokenHash);
        if (!record || record.expired) return [{}, { records }];
        const next = new Map(records);
        if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
          next.set(tokenHash, { ...record, expired: true });
          return [{ expired: record.scope }, { records: next }];
        }
        next.set(tokenHash, { ...record, lastAlive: alive });
        return [{ scope: record.scope }, { records: next }];
      },
    );
    if (result.expired) yield* revokeComputerUse(result.expired);
    return result.scope;
  });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      const alive = yield* currentAliveMark;
      yield* SynchronizedRef.update(state, ({ records }) => {
        const next = new Map(records);
        for (const [tokenHash, record] of records) {
          if (record.scope.thread.threadId === threadId) {
            next.set(tokenHash, { ...record, lastAlive: alive, expired: false });
          }
        }
        return { records: next };
      });
    },
  );

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.modify(state, ({ records }) => {
      const removed = [];
      const next = new Map(records);
      for (const [key, record] of records) {
        if (!predicate(record)) continue;
        next.delete(key);
        removed.push(record.scope);
      }
      return [removed, { records: next }];
    }).pipe(
      Effect.flatMap((removed) => Effect.forEach(removed, revokeComputerUse, { discard: true })),
      Effect.uninterruptible,
    );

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
    ...(computerUse
      ? {
          computerUse: {
            recordLocalTurn: Effect.fn("McpSessionRegistry.recordLocalTurn")(
              function* (runId, message) {
                if (!(yield* computerUse.isObservationAvailable)) return;
                localTurns.set(runId, {
                  threadId: message.threadId,
                  fingerprint: messageFingerprint(message),
                });
                if (localTurns.size > 2048) {
                  const oldest = localTurns.keys().next().value;
                  if (oldest !== undefined) localTurns.delete(oldest);
                }
              },
            ),
            clearLocalTurns: Effect.fn("McpSessionRegistry.clearLocalTurns")(function* (threadId) {
              for (const [runId, proof] of localTurns) {
                if (proof.threadId === threadId) localTurns.delete(runId);
              }
              const { records } = yield* SynchronizedRef.get(state);
              yield* Effect.forEach(
                records.values(),
                ({ scope }) =>
                  scope.thread.threadId === threadId ? revokeComputerUse(scope) : Effect.void,
                { discard: true },
              );
            }, Effect.uninterruptible),
            hasLocalTurn: (runId) => localTurns.has(runId),
            isLocalTurn: (runId, message) =>
              localTurns.get(runId)?.fingerprint === messageFingerprint(message),
            isCurrent: (scope) =>
              Array.from(SynchronizedRef.getUnsafe(state).records.values()).some(
                (record) => record.scope === scope && !record.expired,
              ),
          },
        }
      : {}),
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
