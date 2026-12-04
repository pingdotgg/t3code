// @effect-diagnostics nodeBuiltinImport:off - Legacy claims sign with the Worker-era Ed25519 PEM key.
import {
  SpacetimeLinkUnavailableError,
  type AuthSessionId,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type Project,
  type ThreadId,
} from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import {
  projectThreadAwarenessV2,
  subagentAwaitsUser,
  turnItemCanChangeUserWait,
  type SubagentRequestAwareness,
} from "@t3tools/shared/agentAwareness";
import { turnItemUpdateCanEndBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { DbConnection } from "@t3tools/spacetime-relay/bindings";
import type {
  EnvironmentTunnel,
  HeldHook,
  IncomingConnectRequest,
} from "@t3tools/spacetime-relay/bindings/types";
import { SenderError, Timestamp } from "@t3tools/spacetime-relay/sdk";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Latch from "effect/Latch";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as NodeCrypto from "node:crypto";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  LINKED_ACCOUNT_SECRET,
  spacetimeDatabaseConfig,
  spacetimeUrlConfig,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

/**
 * What Spacetime last said about this environment's links and tunnel. It
 * outlives a disconnect, so a Spacetime outage doesn't stop a working tunnel.
 */
export interface SpacetimeEnvironmentState {
  readonly connected: boolean;
  readonly linked: boolean;
  /** The Clerk subject of the account linked to this environment; one per machine. */
  readonly account: string | null;
  /** The module's `my_tunnel` row: `released` until asked for again, `off` when remote access was turned off. */
  readonly tunnel: EnvironmentTunnel | null;
  /** Where webhooks reach this environment through the module, while it is linked. */
  readonly hooks: WebhookEndpoint | null;
}

export interface WebhookEndpoint {
  /** A hook's URL is this followed by `/<hook id>/<token>`. */
  readonly baseUrl: string;
  /** Whether the module holds requests while this environment is offline. */
  readonly hold: boolean;
}

export const OFFLINE_ENVIRONMENT: SpacetimeEnvironmentState = {
  connected: false,
  linked: false,
  account: null,
  tunnel: null,
  hooks: null,
};

const notConfigured = () =>
  Effect.fail(
    new SpacetimeLinkUnavailableError({
      message: "Live agents is not configured on this environment. Set T3CODE_SPACETIME_URL.",
    }),
  );

/**
 * Connects this environment to the Spacetime module in `infra/spacetime-relay`.
 * Enabled by T3CODE_SPACETIME_URL.
 */
export interface SpacetimeRelayShape {
  /**
   * The link lives as long as the caller's session: revoking it drops the link.
   * A `remote` link also lets its owner connect through T3 Connect.
   */
  readonly createLinkCode: (
    sessionId: AuthSessionId,
    remote: boolean,
  ) => Effect.Effect<string, SpacetimeLinkUnavailableError>;
  readonly environment: Effect.Effect<SpacetimeEnvironmentState>;
  /** The current environment state, then every change to it. */
  readonly environmentChanges: Stream.Stream<SpacetimeEnvironmentState>;
  /** Asks for a tunnel to http://<originHost>:<originPort>; `environment` shows it once ready. */
  readonly requestTunnel: (
    originPort: number,
    originHost: string,
  ) => Effect.Effect<void, SpacetimeLinkUnavailableError>;
  /**
   * Over the live connection, or a short one of its own while that is down.
   * `off` when remote access was turned off, rather than the environment stopping.
   */
  readonly releaseTunnel: (off: boolean) => Effect.Effect<void, SpacetimeLinkUnavailableError>;
  /** Drops every account link to this environment. */
  readonly forgetLinks: Effect.Effect<void, SpacetimeLinkUnavailableError>;
  /** Tells linked clients whether the tunnel connector reaches Cloudflare, now and on every connect. */
  readonly reportTunnelConnected: (connected: boolean) => Effect.Effect<void>;
  /** Webhook requests the module took for this environment, each until acknowledged. */
  readonly heldHooks: Stream.Stream<HeldHook>;
  /** Drops a held request once handled; one left behind arrives again after a reconnect. */
  readonly ackHeldHook: (id: bigint) => Effect.Effect<void>;
  /** Whether the module still holds a request; true while disconnected, since it can't say. */
  readonly heldHookPending: (id: bigint) => Effect.Effect<boolean>;
  /** Whether the module holds webhook requests while this environment is offline. */
  readonly setHoldWebhooks: (
    hold: boolean,
  ) => Effect.Effect<void, SpacetimeLinkUnavailableError | ServerSecretStore.SecretStoreError>;
  /**
   * Starts the live connection. The server connects only once it has a reason
   * to: it was linked before, remote access is on (the caller of this), or a
   * client asks for a link code.
   */
  readonly connect: Effect.Effect<void>;
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class SpacetimeRelay extends Context.Reference<SpacetimeRelayShape>(
  "t3/relay/SpacetimeRelay",
  {
    // Environments without Spacetime configured, and tests, get this.
    defaultValue: () => ({
      createLinkCode: notConfigured,
      environment: Effect.succeed(OFFLINE_ENVIRONMENT),
      environmentChanges: Stream.empty,
      requestTunnel: notConfigured,
      releaseTunnel: notConfigured,
      forgetLinks: notConfigured(),
      reportTunnelConnected: () => Effect.void,
      heldHooks: Stream.empty,
      ackHeldHook: () => Effect.void,
      heldHookPending: () => Effect.succeed(true),
      setHoldWebhooks: notConfigured,
      connect: Effect.void,
      start: () => Effect.void,
    }),
  },
) {}

class SpacetimeCallError extends Schema.TaggedError<SpacetimeCallError>()("SpacetimeCallError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

const isCallError = Schema.is(SpacetimeCallError);

export const callErrorMessage = (error: SpacetimeCallError) =>
  error.cause instanceof Error ? error.cause.message : String(error.cause);

const NO_ANSWER = "Live agents did not answer.";

/** Whether `error` is a call that timed out, which suggests a dead connection. */
export const isUnanswered = (error: unknown) => isCallError(error) && error.cause === NO_ANSWER;

/**
 * Runs a reducer or procedure call. The SDK never settles one whose
 * connection dropped, so a call Spacetime does not answer in time fails.
 */
export const call = (operation: string, run: () => Promise<unknown>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new SpacetimeCallError({ operation, cause }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(new SpacetimeCallError({ operation, cause: NO_ANSWER })),
    }),
    Effect.asVoid,
  );

/**
 * A failure as it may be logged. The SDK's connect errors can carry the
 * identity token (it puts `?token=` in the socket URL), so those are reduced to
 * their operation; a call's reason is the module's own words.
 */
export const safeFailure = (error: unknown) =>
  isCallError(error)
    ? {
        operation: error.operation,
        reason: error.operation === "connect" ? "could not connect" : callErrorMessage(error),
      }
    : { operation: "connect", reason: error instanceof Error ? error.message : String(error) };

export interface SpacetimeTarget {
  readonly url: string;
  readonly database: string;
}

/** One spelling per server, so a trailing slash never costs the environment its identity. */
export const normalizeTarget = (target: SpacetimeTarget): SpacetimeTarget => {
  const url = target.url.trim();
  const parsed = URL.canParse(url) ? new URL(url) : null;
  return {
    url: (parsed ? `${parsed.protocol}//${parsed.host}${parsed.pathname}` : url).replace(
      /\/+$/u,
      "",
    ),
    database: target.database.trim(),
  };
};

const sameTarget = (a: SpacetimeTarget, b: SpacetimeTarget) =>
  a.url === b.url && a.database === b.database;

// A token is the environment's Spacetime identity on the server and database
// that issued it, so each target keeps its own and switching never loses one.
const identitySecret = (target: SpacetimeTarget) =>
  `spacetime-identity-${NodeCrypto.createHash("sha256").update(`${target.url}\n${target.database}`).digest("hex").slice(0, 32)}`;

// The target this environment last connected to, which the CLI falls back to.
const LAST_CONNECTION_SECRET = "spacetime-connection";
// Present while this environment has links, so a restart knows to connect.
export const LINKED_SECRET = "spacetime-linked";
// The random key in this environment's webhook URLs.
const HOOK_ENDPOINT_SECRET = "spacetime-hook-endpoint";
// "true" to hold webhooks while offline; the name the Worker relay's setting used, so it carries over.
const HOLD_WEBHOOKS_SECRET = "cloud-hold-webhooks-while-offline";

/** The module's webhook route for `target`, up to the endpoint key. */
const hookRouteUrl = (target: SpacetimeTarget) =>
  `${target.url.replace(/^ws(s?):/u, "http$1:")}/v1/database/${encodeURIComponent(target.database)}/route/hooks?t3=`;

/** Whether this environment had links the last time it was connected. */
export const readLinkedMarker = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return Option.isSome(yield* secrets.get(LINKED_SECRET).pipe(Effect.orElseSucceed(Option.none)));
});

/**
 * The base of this environment's webhook URLs while it is linked: the module's
 * route and its endpoint key. Null without Spacetime, a link, or a key yet.
 */
export const readWebhookBaseUrl = Effect.gen(function* () {
  const url = yield* spacetimeUrlConfig;
  if (Option.isNone(url)) return null;
  const target = normalizeTarget({ url: url.value, database: yield* spacetimeDatabaseConfig });
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const [linked, key] = yield* Effect.all([
    secrets.get(LINKED_SECRET),
    secrets.get(HOOK_ENDPOINT_SECRET),
  ]).pipe(Effect.orElseSucceed(() => [Option.none(), Option.none()] as const));
  if (Option.isNone(linked) || Option.isNone(key)) return null;
  return `${hookRouteUrl(target)}${new TextDecoder().decode(key.value)}`;
}).pipe(Effect.orElseSucceed(() => null));

/**
 * Forgets what only a linked account chose, once its links are gone, as
 * `t3 connect unlink` does without a server: the account, and holding webhooks.
 */
export const forgetLinkedAccount = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* secrets.remove(LINKED_ACCOUNT_SECRET);
  yield* secrets.remove(HOLD_WEBHOOKS_SECRET);
});

/** Records a link made without a running server, as `t3 connect link` does. */
export const markLinked = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* secrets.set(LINKED_SECRET, new Uint8Array([1]));
});

// The Ed25519 key this environment's links on the Worker relay were made with,
// as that server stored it: a JSON pair, or two PEM files before that. Kept
// until the environment claims those links (`claim_legacy`), then deleted.
const LEGACY_KEY_SECRETS = [
  "cloud-link-ed25519-key-pair",
  "cloud-link-ed25519-private-key",
  "cloud-link-ed25519-public-key",
] as const;
const decodeLegacyKeyPair = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ privateKey: Schema.String })),
);

/** The legacy key's private PEM, if this environment still holds one. */
const readLegacyKey = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const read = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
        Effect.orElseSucceed(Option.none<string>),
      );
  const pair = yield* read(LEGACY_KEY_SECRETS[0]);
  if (Option.isNone(pair)) return yield* read(LEGACY_KEY_SECRETS[1]);
  return yield* decodeLegacyKeyPair(pair.value).pipe(
    Effect.map(({ privateKey }) => Option.some(privateKey)),
    Effect.orElseSucceed(Option.none<string>),
  );
});

/**
 * The proof `claim_legacy` checks: the legacy key's raw public key, and its
 * signature of `t3-connect-migrate:v1:<identity>` (the message
 * infra/spacetime-relay/spacetimedb/src/legacy.ts verifies).
 */
export const legacyClaim = (privateKeyPem: string, identityHex: string) => {
  const key = NodeCrypto.createPrivateKey(privateKeyPem);
  const { x } = NodeCrypto.createPublicKey(key).export({ format: "jwk" });
  return {
    publicKey: Buffer.from(x!, "base64url").toString("hex"),
    signature: NodeCrypto.sign(
      null,
      Buffer.from(`t3-connect-migrate:v1:${identityHex}`),
      key,
    ).toString("hex"),
  };
};
const StoredConnection = Schema.fromJsonString(
  Schema.Struct({ url: Schema.String, database: Schema.String }),
);
const decodeStoredConnection = Schema.decodeEffect(StoredConnection);
const encodeStoredConnection = Schema.encodeEffect(StoredConnection);

const readLastConnection = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bytes = yield* secrets.get(LAST_CONNECTION_SECRET);
  if (Option.isNone(bytes)) return undefined;
  return normalizeTarget(yield* decodeStoredConnection(new TextDecoder().decode(bytes.value)));
}).pipe(Effect.orElseSucceed(() => undefined));

/**
 * The environment's identity token on a target, undefined before its first
 * connection. A failed read fails the connection rather than minting a new identity.
 */
export const readIdentityToken = Effect.fnUntraced(function* (target: SpacetimeTarget) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const stored = yield* secrets.get(identitySecret(target));
  return Option.isSome(stored) ? new TextDecoder().decode(stored.value) : undefined;
});

/** Keeps the token a connection to `target` came up with, and makes it the last target. */
export const saveIdentityToken = Effect.fnUntraced(function* (
  target: SpacetimeTarget,
  previous: string | undefined,
  token: string,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  if (token !== previous) {
    yield* secrets.set(identitySecret(target), new TextEncoder().encode(token));
  }
  const last = yield* readLastConnection;
  if (!last || !sameTarget(last, target)) {
    const json = yield* encodeStoredConnection(target);
    yield* secrets.set(LAST_CONNECTION_SECRET, new TextEncoder().encode(json));
  }
});

/**
 * A connection to `target` that disconnects with the scope. Connecting is
 * interruptible, so a caller's shorter timeout (shutdown's release) cuts it
 * short and closes the pending connection.
 */
const openConnection = (target: SpacetimeTarget, token: string | undefined) =>
  Effect.acquireRelease(
    Effect.callback<
      {
        readonly conn: DbConnection;
        readonly token: string;
        readonly closed: Promise<void>;
        /** Disconnects and settles `closed` at once, even on a socket that never reports closing. */
        readonly close: () => void;
      },
      SpacetimeCallError
    >((resume) => {
      let markClosed = () => {};
      const closed = new Promise<void>((done) => {
        markClosed = done;
      });
      const conn = DbConnection.builder()
        .withUri(target.url)
        .withDatabaseName(target.database)
        .withToken(token)
        .onConnect((conn, _identity, newToken) =>
          resume(
            Effect.succeed({
              conn,
              token: newToken,
              closed,
              close: () => {
                conn.disconnect();
                markClosed();
              },
            }),
          ),
        )
        .onConnectError((_ctx, cause) => {
          markClosed();
          resume(Effect.fail(new SpacetimeCallError({ operation: "connect", cause })));
        })
        .onDisconnect(() => markClosed())
        .build();
      // A connection that opens after its caller gave up (a timeout) is closed.
      return Effect.sync(() => conn.disconnect());
    }).pipe(Effect.timeout("30 seconds")),
    ({ conn }) => Effect.sync(() => conn.disconnect()),
    { interruptible: true },
  );

/**
 * Connects as this environment to a normalized target (minting and storing
 * its identity token on first use) and registers it with the module.
 * Disconnects with the scope.
 */
const connectEnvironment = Effect.fnUntraced(function* (target: SpacetimeTarget) {
  const stored = yield* readIdentityToken(target);
  const opened = yield* openConnection(target, stored);
  yield* saveIdentityToken(target, stored, opened.token);
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  yield* call("register_environment", () =>
    opened.conn.reducers.registerEnvironment({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
    }),
  );
  return opened;
});

/**
 * Where the CLI reaches this environment's Spacetime identity:
 * T3CODE_SPACETIME_URL, or else the server it last connected to.
 */
export const cliConnectionTarget = Effect.gen(function* () {
  const url = yield* spacetimeUrlConfig;
  if (Option.isSome(url))
    return normalizeTarget({ url: url.value, database: yield* spacetimeDatabaseConfig });
  return yield* readLastConnection;
});

/**
 * Offers a one-time code that links this environment to whoever redeems it.
 * A `remote` code also lets its owner connect through T3 Connect.
 */
export const offerLinkCode = Effect.fnUntraced(function* (
  conn: DbConnection,
  offer: { readonly session: string; readonly remote: boolean },
) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  const code = NodeCrypto.randomBytes(32).toString("hex");
  yield* call("offer_link", () =>
    conn.reducers.offerLink({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      code,
      ...offer,
    }),
  );
  return code;
});

/**
 * Redeems a link code as whoever `token` signs in as: `t3 connect` passes the
 * CLI's Clerk access token, so the link belongs to the account.
 */
export const acceptLinkCode = (target: SpacetimeTarget, token: string, code: string) =>
  openConnection(target, token).pipe(
    Effect.flatMap(({ conn }) => call("accept_link", () => conn.reducers.acceptLink({ code }))),
    Effect.scoped,
    // Connection errors can carry the token, so only a refused call's reason reaches the caller.
    Effect.mapError(
      (error) =>
        new SpacetimeLinkUnavailableError({
          message:
            error._tag === "SpacetimeCallError" && error.operation === "accept_link"
              ? `Live agents at ${target.url} refused the link: ${callErrorMessage(error)}`
              : `Could not reach Live agents at ${target.url}.`,
        }),
    ),
  );

/** Runs `use` over a short connection as this environment. */
export const withEnvironmentConnection = <A, E, R>(
  target: SpacetimeTarget,
  use: (opened: { readonly conn: DbConnection }) => Effect.Effect<A, E, R>,
) =>
  connectEnvironment(target).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not connect to Spacetime", safeFailure(error)),
    ),
    // Connection errors can carry the identity token, so only the module
    // refusing this environment gives the caller its reason.
    Effect.mapError(
      (error) =>
        new SpacetimeLinkUnavailableError({
          message:
            isCallError(error) && error.operation === "register_environment" && !isUnanswered(error)
              ? `Live agents at ${target.url} refused this environment: ${callErrorMessage(error)}`
              : `Could not reach Live agents at ${target.url}.`,
        }),
    ),
    Effect.flatMap(use),
    Effect.scoped,
  );

type Job =
  | { readonly _tag: "sync" }
  | { readonly _tag: "revoke" }
  | { readonly _tag: "status" }
  | { readonly _tag: "claim" }
  | { readonly _tag: "hooks" }
  | { readonly _tag: "thread"; readonly threadId: ThreadId };
const SYNC: Job = { _tag: "sync" };
const HOOKS: Job = { _tag: "hooks" };
const REVOKE: Job = { _tag: "revoke" };
const STATUS: Job = { _tag: "status" };
const CLAIM: Job = { _tag: "claim" };

/**
 * What a connection runs once its rows load, in order. Threads that changed
 * while it was down go out one by one first, so their changes alert as they
 * would have; the sync after them never alerts.
 */
export const jobsOnLoad = (missed: Iterable<ThreadId>): Job[] => [
  ...Array.from(missed, (threadId) => ({ _tag: "thread" as const, threadId })),
  STATUS,
  REVOKE,
  SYNC,
];

// Links carry a digest of the session, so Spacetime never sees T3 session ids.
const sessionTag = (sessionId: AuthSessionId) =>
  NodeCrypto.createHash("sha256").update(sessionId).digest("hex");

/**
 * The link sessions to drop: revoked sessions that still hold a link. Expiry
 * is not revocation: T3 Connect clients get a new session every hour and keep
 * their link. A desktop restart revokes the desktop's previous session by
 * replacing it, so desktop sessions are skipped.
 */
export function revokedLinkSessions(
  linkSessions: Iterable<string>,
  revoked: ReadonlyArray<{ readonly sessionId: AuthSessionId; readonly subject: string }>,
): ReadonlyArray<string> {
  const linked = new Set(linkSessions);
  return revoked.flatMap(({ sessionId, subject }) => {
    const tag = sessionTag(sessionId);
    return subject !== "desktop-bootstrap" && linked.has(tag) ? [tag] : [];
  });
}

// Tables with a primary key report a changed row as an update, not delete + insert.
const watchRows = (
  table: {
    onInsert(cb: () => void): void;
    onDelete(cb: () => void): void;
    onUpdate?: (cb: () => void) => void;
  },
  onChange: () => void,
) => {
  table.onInsert(onChange);
  table.onDelete(onChange);
  table.onUpdate?.(onChange);
};

const readEnvironment = (conn: DbConnection, hookRoute: string): SpacetimeEnvironmentState => {
  const [tunnel] = Array.from(conn.db.myTunnel.iter());
  const [hooks] = Array.from(conn.db.myHookEndpoint.iter());
  // Links moved from the Worker relay can name several; the one that may connect leads.
  const accounts = Array.from(conn.db.environmentAccounts.iter());
  const account = accounts.find((row) => row.remote) ?? accounts[0];
  return {
    connected: true,
    linked: conn.db.environmentLinks.count() > 0n,
    account: account?.subject ?? null,
    tunnel: tunnel ?? null,
    hooks: hooks ? { baseUrl: `${hookRoute}${hooks.key}`, hold: hooks.hold } : null,
  };
};

function isTurnItemPayload(
  payload: unknown,
): payload is Pick<OrchestrationV2TurnItem, "type" | "status"> {
  return (
    typeof payload === "object" && payload !== null && "type" in payload && "status" in payload
  );
}

/** Whether an orchestration event can change a thread's published agent state. */
export function shouldPublishAgentAwarenessEvent(
  event: Pick<OrchestrationV2DomainEvent, "type"> & { readonly payload?: unknown },
): boolean {
  if (
    event.type === "thread.created" &&
    typeof event.payload === "object" &&
    event.payload !== null &&
    "historyOrigin" in event.payload &&
    event.payload.historyOrigin === "v1_import"
  ) {
    return false;
  }
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.metadata-updated":
    case "thread.pull-request-link-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.settled":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "run.created":
    case "run.updated":
    case "runtime-request.updated":
    case "subagent.updated":
    case "provider-thread.updated":
      return true;
    // Unsettling must not re-alert a dismissed result.
    case "thread.unsettled":
    case "thread.guest-share-updated":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.visit-recorded":
    case "thread.marked-unread":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "run.background-work-cancelled":
    case "run.output-submitted":
    case "run-attempt.created":
    case "run-attempt.updated":
    case "node.updated":
    case "provider-session.attached":
    case "provider-session.updated":
    case "provider-session.detached":
    case "provider-turn.updated":
    case "turn-item.updated":
      return (
        isTurnItemPayload(event.payload) &&
        (turnItemUpdateCanEndBackgroundWork(event.payload) ||
          turnItemCanChangeUserWait(event.payload))
      );
    case "message.updated":
    case "plan.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return false;
  }
}

export function agentAwarenessPublishIdentity(state: RelayAgentActivityState | null): string {
  if (state === null) {
    return "null";
  }
  const { updatedAt: _updatedAt, ...meaningfulState } = state;
  return JSON.stringify(meaningfulState);
}

const RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH = 160;
const REDACTED_RELAY_AGENT_FAILURE_DETAIL = "The agent run failed.";

export function sanitizeRelayAgentActivityState(
  state: RelayAgentActivityState | null,
): RelayAgentActivityState | null {
  if (state === null) {
    return null;
  }
  const { detail: _detail, ...rest } = state;
  const detail = (state.phase === "failed" ? REDACTED_RELAY_AGENT_FAILURE_DETAIL : state.detail)
    ?.trim()
    .slice(0, RELAY_AGENT_ACTIVITY_DETAIL_MAX_LENGTH)
    .trim();
  // The module refuses longer text, and one refusal stops a whole sync.
  const capped = {
    ...rest,
    projectTitle: cap(rest.projectTitle, 200),
    threadTitle: cap(rest.threadTitle, 500),
    modelTitle: cap(rest.modelTitle, 200),
    headline: cap(rest.headline, 500),
  };
  return detail ? { ...capped, detail } : capped;
}

const cap = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

// `detail` is an option column, so the key must be present even when unset.
const activityInput = (state: RelayAgentActivityState) => ({
  ...state,
  detail: state.detail,
  updatedAt: new Timestamp(
    BigInt(DateTime.toEpochMillis(DateTime.makeUnsafe(state.updatedAt))) * 1000n,
  ),
});

// The dashboard mirrors T3's active thread list: a run stays until its thread
// is settled, archived, or deleted, and survives server restarts, but a
// finished one only for `FINISHED_ACTIVITY_MAX_AGE_MILLIS`.
// The v2 projection already hides settled work and threads outside the list (subagents, side chats).
const isListedThread = (thread: AgentAwarenessThread) => thread.archivedAt === null;

// Checked at completion time, so a completion processed after the wake stays silent too.
function snoozedCompletion(
  thread: AgentAwarenessThread,
  state: { readonly phase: string } | null,
): boolean {
  if (state?.phase !== "completed" || thread.latestRunCompletedAt == null) return false;
  const completedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt);
  if (thread.snoozedAt != null && completedAt < DateTime.toEpochMillis(thread.snoozedAt)) {
    return false;
  }
  return isSnoozed(thread, completedAt);
}

/** How long a finished (completed or failed) run stays on the dashboard. */
export const FINISHED_ACTIVITY_MAX_AGE_MILLIS = 30 * 60_000;

/** A listed thread's agent state to publish; a run that finished long ago has none. */
const liveAgentState = (
  environmentId: EnvironmentId,
  project: Pick<Project, "title">,
  thread: AgentAwarenessThread,
  nowMs: number,
  pendingSubagentRequest: SubagentRequestAwareness | null = null,
) => {
  const projected = projectThreadAwarenessV2({
    environmentId,
    project,
    thread,
    pendingSubagentRequest,
  });
  const state = snoozedCompletion(thread, projected)
    ? null
    : sanitizeRelayAgentActivityState(projected);
  const finished = state?.phase === "completed" || state?.phase === "failed";
  return finished &&
    nowMs - DateTime.toEpochMillis(DateTime.makeUnsafe(state.updatedAt)) >
      FINISHED_ACTIVITY_MAX_AGE_MILLIS
    ? null
    : state;
};

/**
 * Returns the state to send, null to drop the thread's row, or undefined when
 * there is nothing to send. `published` is the identity last sent, undefined
 * when the thread has no row.
 */
export function nextAgentActivity(input: {
  readonly listed: boolean;
  readonly state: RelayAgentActivityState | null;
  readonly published: string | undefined;
}): RelayAgentActivityState | null | undefined {
  const next = input.listed ? input.state : null;
  // The last sync set the baseline, so an unpublished thread has no row.
  if (next === null && input.published === undefined) return undefined;
  return input.published === agentAwarenessPublishIdentity(next) ? undefined : next;
}

const PUBLISH_HOLD_MILLIS = 5_000;

/**
 * Mid-write projections must hold `PUBLISH_HOLD_MILLIS` before going out:
 * "completed" (a run can end moments before its continuation starts, and a
 * booting session reads "ready"; either would alert "Done") and null for a
 * listed thread (it would vanish from every card).
 */
export function publishHold(input: {
  readonly listed: boolean;
  readonly next: RelayAgentActivityState | null;
  readonly heldSince: number | undefined;
  readonly nowMs: number;
}) {
  const held = input.next?.phase === "completed" || (input.next === null && input.listed);
  if (!held) return { send: true, heldSince: undefined };
  const heldSince = input.heldSince ?? input.nowMs;
  return { send: input.nowMs - heldSince >= PUBLISH_HOLD_MILLIS, heldSince };
}

/**
 * A completion settled while its hold ran, rather than resumed: it still
 * alerts, and the card clears after it. Only settling may hide it; a queued
 * or silent run also projects to null.
 */
export function completionHiddenBySettle(
  environmentId: EnvironmentId,
  project: Pick<Project, "title">,
  thread: AgentAwarenessThread,
  nowMs: number,
) {
  if (thread.settledOverride !== "settled") return null;
  const state = liveAgentState(environmentId, project, { ...thread, settledOverride: null }, nowMs);
  return state?.phase === "completed" ? state : null;
}

/** The request a subagent waits on the user for, which makes its top-level thread wait. */
export const subagentWaitRequestId = (thread: AgentAwarenessThread | null) =>
  thread !== null && thread.archivedAt === null && subagentAwaitsUser(thread)
    ? thread.pendingRuntimeRequest?.id
    : undefined;

/** The newest wait among a thread's waiting subagents, the one to announce. */
export function newestSubagentWait(
  children: ReadonlyArray<AgentAwarenessThread>,
): SubagentRequestAwareness | null {
  let newest: SubagentRequestAwareness | null = null;
  for (const child of children) {
    const requestId = subagentWaitRequestId(child);
    if (requestId === undefined) continue;
    if (newest === null || DateTime.isGreaterThan(child.updatedAt, newest.updatedAt)) {
      newest = {
        requestId,
        updatedAt: child.updatedAt,
        waitsForInput: child.pendingRuntimeRequest?.kind === "user_input",
      };
    }
  }
  return newest;
}

/** Every thread the dashboard shows at `nowMs`, with its current agent state. */
export function resolveLiveAgentThreads(input: {
  readonly environmentId: EnvironmentId;
  readonly projects: ReadonlyArray<Pick<Project, "id" | "title">>;
  readonly threads: ReadonlyArray<AgentAwarenessThread>;
  readonly nowMs: number;
  /** What a waiting subagent below each top-level thread waits for. */
  readonly subagentWaits?: ReadonlyMap<ThreadId, SubagentRequestAwareness>;
}) {
  const projectById = new Map(input.projects.map((project) => [project.id, project]));
  return input.threads.flatMap((thread) => {
    const project = projectById.get(thread.projectId);
    const state =
      project && isListedThread(thread)
        ? liveAgentState(
            input.environmentId,
            project,
            thread,
            input.nowMs,
            input.subagentWaits?.get(thread.id) ?? null,
          )
        : null;
    return state ? [{ threadId: thread.id, state }] : [];
  });
}

/**
 * Whether to mint for a request the module let through: from an account this
 * environment lists, and for a well-formed key thumbprint. The module already
 * checked the link, and checks expiry by its own clock when answered; this
 * keeps a stale or buggy module from minting for anyone else.
 */
export const connectRequestAnswerable = (
  request: IncomingConnectRequest,
  accounts: ReadonlySet<string>,
) => accounts.has(request.subject) && /^[A-Za-z0-9_-]{43}$/.test(request.thumbprint);

/**
 * The credential answering a connect request. With device approval on, a
 * device key this environment hasn't trusted yet gets one that waits for
 * someone to approve it.
 */
export const mintConnectCredential = Effect.fn("SpacetimeRelay.mintConnectCredential")(function* (
  proofKeyThumbprint: string,
) {
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const { requireConnectDeviceApproval } = yield* settings.getSettings;
  return yield* environmentAuth.issueConnectCredential({
    proofKeyThumbprint,
    requireApproval: requireConnectDeviceApproval,
  });
});

// 1 s doubling to 5 min, jittered so environments don't reconnect in lockstep.
// Every environment retrying a struggling server is itself load, so the cap is
// minutes.
const RECONNECT_BACKOFF = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("5 minutes"),
]).pipe(Schedule.jittered);
// A session that stayed up this long ends cleanly, which resets the backoff.
const STABLE_SESSION_MILLIS = 60_000;
// Its reconnect waits a random 0-5 s, so a restart isn't met by every environment at once.
const CLEAN_RECONNECT_JITTER_MILLIS = 5_000;
const RETRY_INTERVAL = "2 minutes";

const make = Effect.gen(function* () {
  const url = yield* spacetimeUrlConfig;
  if (Option.isNone(url)) return SpacetimeRelay.defaultValue();
  const target = normalizeTarget({ url: url.value, database: yield* spacetimeDatabaseConfig });

  const secrets = yield* ServerSecretStore.ServerSecretStore;
  // Opened once the server has a reason to connect; see `connect`.
  const wanted = yield* Latch.make(false);
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threadManagement = yield* ThreadManagement.ThreadManagementService;
  const projectService = yield* ProjectService.ProjectService;
  const sessionStore = yield* SessionStore.SessionStore;
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  // A policy without T3 Connect unlinks at startup and refuses new links,
  // tunnels and connect credentials.
  const connectRefused = ManagedLimits.allowsConnect(policy)
    ? null
    : new SpacetimeLinkUnavailableError({ message: ManagedLimits.refuseConnect(policy).message });
  // Hold timers end with the layer.
  const layerScope = yield* Effect.scope;
  const jobs = yield* Queue.unbounded<Job>();
  // Jobs waiting in `jobs`. Every job sends the latest state when it runs, so
  // one already waiting covers a new one of the same kind (or thread).
  const pending = new Set<string>();
  const jobKey = (job: Job) => (job._tag === "thread" ? `thread:${job.threadId}` : job._tag);
  const enqueue = (job: Job) => {
    const key = jobKey(job);
    if (pending.has(key)) return;
    pending.add(key);
    Queue.offerUnsafe(jobs, job);
  };
  // Kept apart from `jobs` so a connect never waits behind a large sync.
  const connectRequests = yield* Queue.unbounded<{
    readonly conn: DbConnection;
    readonly request: IncomingConnectRequest;
  }>();
  const environmentState = yield* SubscriptionRef.make(OFFLINE_ENVIRONMENT);
  const hookRoute = hookRouteUrl(target);
  // Held webhook requests, for the one consumer of `heldHooks`.
  const heldHooks = yield* Queue.unbounded<HeldHook>();
  // Last state sent per thread; only the single job consumer touches it.
  const published = new Map<ThreadId, string>();
  // Threads that changed while no connection had its rows loaded (`jobsOnLoad`).
  const missed = new Set<ThreadId>();
  // When each held thread's hold started (`publishHold`), and which of those
  // holds started on a completion.
  const publishHolds = new Map<ThreadId, number>();
  const heldCompletions = new Set<ThreadId>();
  // Each waiting subagent's top-level thread, which publishes as waiting too.
  const subagentRequests = new Map<ThreadId, ThreadId>();
  // A failed send may still have landed (a timeout), so its threads get an
  // identity no state has, and their next state is always sent.
  const UNCONFIRMED = "unconfirmed";
  let connection: DbConnection | null = null;
  // Closes `connection` so the connect loop reconnects.
  let closeConnection: (() => void) | null = null;
  // Whether the connect loop failed since the last connection came up.
  let outage = false;
  // The live connection once its subscription's rows are in, so its cache is
  // a whole view of the environment.
  let loaded: DbConnection | null = null;
  // What the next `report_status` says about the tunnel connector.
  let tunnelConnected = false;
  // STATUS, REVOKE, CLAIM and HOOKS jobs whose last run failed, queued again every
  // `RETRY_INTERVAL`: a status nobody sees and a revoked session keeping its
  // link would otherwise last until the next reconnect.
  const unfinished = new Set<Job>();

  const provideEnvironment = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      Effect.provideService(ServerEnvironment.ServerEnvironment, serverEnvironment),
    );

  const session = Effect.gen(function* () {
    const { conn, closed, close } = yield* provideEnvironment(connectEnvironment(target));
    // Set before subscribing, so the jobs its rows queue find the connection.
    connection = conn;
    closeConnection = close;
    outage = false;
    // One pending signal is enough: the reader always takes the latest rows.
    const changed = yield* Queue.dropping<void>(1);
    const markChanged = () => Queue.offerUnsafe(changed, undefined);
    let subscriptionError: string | undefined;

    conn
      .subscriptionBuilder()
      .onApplied(() => {
        // Watching starts after the initial rows, so a half-loaded cache is
        // never taken for the environment's state. Revocations missed while
        // disconnected are caught up on (re)connect.
        loaded = conn;
        conn.db.environmentLinks.onInsert(() => enqueue(SYNC));
        watchRows(conn.db.environmentLinks, markChanged);
        watchRows(conn.db.environmentAccounts, markChanged);
        watchRows(conn.db.myTunnel, markChanged);
        const answer = (request: IncomingConnectRequest) =>
          Queue.offerUnsafe(connectRequests, { conn, request });
        for (const request of conn.db.incomingConnectRequests.iter()) answer(request);
        conn.db.incomingConnectRequests.onInsert((_ctx, request) => answer(request));
        watchRows(conn.db.myHookEndpoint, markChanged);
        for (const hook of conn.db.myHeldHooks.iter()) Queue.offerUnsafe(heldHooks, hook);
        conn.db.myHeldHooks.onInsert((_ctx, hook) => Queue.offerUnsafe(heldHooks, hook));
        enqueue(CLAIM);
        enqueue(HOOKS);
        for (const job of jobsOnLoad(missed)) enqueue(job);
        missed.clear();
        markChanged();
      })
      // The rows would go stale, so reconnect, which subscribes again.
      .onError((ctx) => {
        subscriptionError = String(ctx.event);
        conn.disconnect();
      })
      .subscribe([
        "SELECT * FROM environment_links",
        "SELECT * FROM environment_accounts",
        "SELECT * FROM my_tunnel",
        "SELECT * FROM incoming_connect_requests",
        "SELECT * FROM my_hook_endpoint",
        "SELECT * FROM my_held_hooks",
      ]);
    yield* Queue.take(changed).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          SubscriptionRef.set(environmentState, readEnvironment(conn, hookRoute)),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* Effect.sleep(RETRY_INTERVAL).pipe(
      Effect.andThen(
        Effect.sync(() => {
          for (const job of unfinished) enqueue(job);
        }),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    const connectedAt = yield* Clock.currentTimeMillis;
    yield* Effect.logInfo("connected to Spacetime", target);
    yield* Effect.promise(() => closed);
    if (subscriptionError !== undefined) {
      yield* Effect.logWarning("Spacetime subscription failed", { error: subscriptionError });
    }
    yield* Effect.logWarning("Spacetime connection closed");
    if ((yield* Clock.currentTimeMillis) - connectedAt < STABLE_SESSION_MILLIS) {
      return yield* new SpacetimeCallError({ operation: "connection", cause: "closed early" });
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(
      Effect.suspend(() => {
        connection = null;
        closeConnection = null;
        loaded = null;
        return SubscriptionRef.updateSome(environmentState, (state) =>
          state.connected ? Option.some({ ...state, connected: false }) : Option.none(),
        );
      }),
    ),
  );

  // Warns on an outage's first failure; the retries after it log at debug.
  const connectLoop = session.pipe(
    Effect.sandbox,
    Effect.tapError((cause) =>
      Effect.suspend(() => {
        const log = outage ? Effect.logDebug : Effect.logWarning;
        outage = true;
        return log("Spacetime connection failed", safeFailure(Cause.squash(cause)));
      }),
    ),
    Effect.retry(RECONNECT_BACKOFF),
    Effect.andThen(Random.nextBetween(0, CLEAN_RECONNECT_JITTER_MILLIS)),
    Effect.flatMap((millis) => Effect.sleep(millis)),
    Effect.forever,
  );

  const readAwarenessThread = (threadId: ThreadId) =>
    threadManagement.getAgentAwarenessSnapshot(threadId).pipe(
      Effect.orDie,
      Effect.map((snapshot) => snapshot.threads[0] ?? null),
    );

  // The subagent helpers run per event inside a publish span, so they stay untraced.
  const findTopLevelThreadId = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current?.lineage.relationshipToParent === "subagent" ||
      current?.lineage.sideChat === true
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readAwarenessThread(parentId);
    }
    return current?.id ?? null;
  });

  /** Records whether `threadId`, a possible subagent, waits; returns the top-level thread to republish. */
  const trackSubagentRequest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    known?: AgentAwarenessThread | null,
  ) {
    const thread = known === undefined ? yield* readAwarenessThread(threadId) : known;
    const previous = subagentRequests.get(threadId);
    if (subagentWaitRequestId(thread) === undefined || thread === null) {
      subagentRequests.delete(threadId);
      return previous ?? null;
    }
    const topLevelThreadId = previous ?? (yield* findTopLevelThreadId(thread));
    if (topLevelThreadId === null) return null;
    subagentRequests.set(threadId, topLevelThreadId);
    return topLevelThreadId;
  });

  // A child's change can be missed while no connection had its rows loaded,
  // so each waiting child is read again before its parent is published.
  const currentSubagentRequestFor = Effect.fnUntraced(function* (topLevelThreadId: ThreadId) {
    const children: Array<AgentAwarenessThread> = [];
    for (const [childId, parentId] of subagentRequests) {
      if (parentId !== topLevelThreadId) continue;
      const child = yield* readAwarenessThread(childId);
      if (subagentWaitRequestId(child) === undefined || child === null) {
        subagentRequests.delete(childId);
      } else {
        children.push(child);
      }
    }
    return newestSubagentWait(children);
  });

  const syncAll = Effect.fn("SpacetimeRelay.syncAll")(function* (conn: DbConnection) {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    // A failed local read is a defect: the job consumer logs it, and the connection stays up.
    const { projects } = yield* projectService.snapshot.pipe(Effect.orDie);
    const snapshot = yield* threadManagement.getAgentAwarenessSnapshot().pipe(Effect.orDie);
    // Live subagents aren't listed, but a waiting one makes its top-level thread wait.
    const liveChildren = (yield* threadManagement.listActiveShellIndex().pipe(Effect.orDie)).filter(
      (entry) => entry.lineage.relationshipToParent === "subagent" && entry.mayBeLive,
    );
    for (const entry of liveChildren) yield* trackSubagentRequest(entry.id);
    const subagentWaits = new Map<ThreadId, SubagentRequestAwareness>();
    for (const topLevelThreadId of new Set(subagentRequests.values())) {
      const wait = yield* currentSubagentRequestFor(topLevelThreadId);
      if (wait) subagentWaits.set(topLevelThreadId, wait);
    }
    // A held completion goes out when its hold ends, so it still alerts.
    const threads = resolveLiveAgentThreads({
      environmentId,
      projects,
      threads: snapshot.threads,
      nowMs: yield* Clock.currentTimeMillis,
      subagentWaits,
    }).filter(({ threadId }) => !publishHolds.has(threadId));
    yield* call("sync_agent_activity", () =>
      conn.reducers.syncAgentActivity({
        threads: threads.map(({ threadId, state }) => ({
          threadId,
          state: activityInput(state),
        })),
      }),
    ).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          for (const threadId of [...published.keys(), ...threads.map((t) => t.threadId)]) {
            published.set(threadId, UNCONFIRMED);
          }
        }),
      ),
    );
    published.clear();
    for (const { threadId, state } of threads) {
      published.set(threadId, agentAwarenessPublishIdentity(state));
    }
    yield* Effect.logInfo("synced agent activity to Spacetime", { count: threads.length });
  });

  const publishThreadState = Effect.fn("SpacetimeRelay.publishThreadState")(function* (
    conn: DbConnection,
    threadId: ThreadId,
    found: AgentAwarenessThread | null,
  ) {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const thread = Option.fromNullishOr(found);
    const project = Option.isSome(thread)
      ? yield* projectService.getById(thread.value.projectId).pipe(Effect.orDie)
      : Option.none<Project>();
    const listed = Option.isSome(thread) && Option.isSome(project) && isListedThread(thread.value);
    const nowMs = yield* Clock.currentTimeMillis;
    const state = listed
      ? liveAgentState(
          environmentId,
          project.value,
          thread.value,
          nowMs,
          yield* currentSubagentRequestFor(threadId),
        )
      : null;
    const computed = nextAgentActivity({ listed, state, published: published.get(threadId) });
    // A held first completion that settled meanwhile projects to "no change",
    // but its hold must still run out so it alerts.
    if (computed === undefined && !(state === null && heldCompletions.has(threadId))) {
      publishHolds.delete(threadId);
      heldCompletions.delete(threadId);
      return;
    }
    const next = computed ?? null;
    const holdAgain = Effect.sleep(PUBLISH_HOLD_MILLIS).pipe(
      Effect.andThen(Effect.sync(() => enqueue({ _tag: "thread", threadId }))),
      Effect.forkIn(layerScope),
    );
    const hold = publishHold({ listed, next, heldSince: publishHolds.get(threadId), nowMs });
    if (hold.heldSince !== undefined && !hold.send) {
      if (!publishHolds.has(threadId)) yield* holdAgain;
      publishHolds.set(threadId, hold.heldSince);
      if (next?.phase === "completed") heldCompletions.add(threadId);
      return;
    }
    publishHolds.delete(threadId);
    const hidden =
      next === null &&
      listed &&
      heldCompletions.has(threadId) &&
      Option.isSome(thread) &&
      Option.isSome(project)
        ? completionHiddenBySettle(environmentId, project.value, thread.value, nowMs)
        : null;
    heldCompletions.delete(threadId);
    const send = hidden ?? next;
    yield* call("publish_agent_activity", () =>
      conn.reducers.publishAgentActivity({
        threadId,
        state: send ? activityInput(send) : undefined,
      }),
    ).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          published.set(threadId, UNCONFIRMED);
          // Likely a dropped connection: send it again before the next sync.
          missed.add(threadId);
        }),
      ),
    );
    if (send) published.set(threadId, agentAwarenessPublishIdentity(send));
    else published.delete(threadId);
    // The settled completion alerted; the card clears after a fresh hold.
    if (hidden) {
      publishHolds.set(threadId, nowMs);
      yield* holdAgain;
    }
  });

  const publishThread = Effect.fn("SpacetimeRelay.publishThread")(function* (
    conn: DbConnection,
    threadId: ThreadId,
  ) {
    // Read only this thread, so each event doesn't scale with every thread.
    const thread = yield* readAwarenessThread(threadId);
    const topLevelThreadId = yield* trackSubagentRequest(threadId, thread);
    yield* publishThreadState(conn, threadId, thread);
    // Inline rather than queued: after a reconnect, missed threads publish
    // before the sync, which never alerts.
    if (topLevelThreadId !== null && topLevelThreadId !== threadId) {
      yield* publishThreadState(
        conn,
        topLevelThreadId,
        yield* readAwarenessThread(topLevelThreadId),
      );
    }
  });

  // Drops links whose session was revoked, so a device that lost access stops
  // seeing agents.
  const revokeLinks = Effect.fn("SpacetimeRelay.revokeLinks")(function* (conn: DbConnection) {
    const sessions = revokedLinkSessions(
      Array.from(conn.db.environmentLinks.iter(), (link) => link.session),
      yield* authSessions.listRevoked(),
    );
    for (const session of sessions) {
      yield* call("revoke_session_links", () => conn.reducers.revokeSessionLinks({ session }));
    }
  });

  // What clients show for this environment: its descriptor, and whether its
  // tunnel is reachable. Always the latest, whichever change queued it.
  const reportStatus = Effect.fn("SpacetimeRelay.reportStatus")(function* (conn: DbConnection) {
    const descriptor = yield* serverEnvironment.getDescriptor;
    yield* call("report_status", () =>
      conn.reducers.reportStatus({ descriptor: JSON.stringify(descriptor), tunnelConnected }),
    );
  });

  // Takes over the links this environment had on the Worker relay, then drops
  // the key; see LEGACY_KEY_SECRETS. Until the export is in, the module refuses,
  // and the claim asks again every RETRY_INTERVAL. A failed call (a dropped
  // connection) retries with the other unfinished jobs.
  const claimLegacyLinks = Effect.fn("SpacetimeRelay.claimLegacyLinks")(function* (
    conn: DbConnection,
  ) {
    const key = yield* provideEnvironment(readLegacyKey);
    if (Option.isNone(key) || !conn.identity) return;
    const identityHex = conn.identity.toHexString();
    const claim = yield* Effect.try({
      try: () => legacyClaim(key.value, identityHex),
      catch: () => "unsigned" as const,
    }).pipe(Effect.option);
    // A key that can't sign never will, so it goes rather than retrying.
    if (Option.isSome(claim)) {
      const refusal = yield* call("claim_legacy", () =>
        conn.reducers.claimLegacy(claim.value),
      ).pipe(
        Effect.as(undefined),
        Effect.catchIf(
          (error) => error.cause instanceof SenderError,
          (error) => Effect.succeed(String(error.cause)),
        ),
      );
      if (refusal !== undefined) {
        yield* Effect.logInfo("waiting to claim this environment's links from the old relay", {
          refusal,
        });
        yield* Effect.sleep(RETRY_INTERVAL).pipe(
          Effect.andThen(Effect.sync(() => enqueue(CLAIM))),
          Effect.forkIn(layerScope),
        );
        return;
      }
      yield* Effect.logInfo("moved this environment's links from the old relay");
    } else {
      yield* Effect.logWarning("dropped an unreadable key from the old relay");
    }
    for (const name of LEGACY_KEY_SECRETS) yield* secrets.remove(name).pipe(Effect.ignore);
  });

  const readHold = secrets
    .get(HOLD_WEBHOOKS_SECRET)
    .pipe(
      Effect.map(
        (bytes) => Option.isSome(bytes) && new TextDecoder().decode(bytes.value) === "true",
      ),
    );

  // Picked on first use, like link codes from the CSPRNG.
  const hookKey = Effect.gen(function* () {
    const stored = yield* secrets.get(HOOK_ENDPOINT_SECRET);
    if (Option.isSome(stored)) return new TextDecoder().decode(stored.value);
    const key = NodeCrypto.randomBytes(16).toString("hex");
    yield* secrets.set(HOOK_ENDPOINT_SECRET, new TextEncoder().encode(key));
    return key;
  });

  // Every connect tells the module the endpoint key and the hold setting.
  const registerHooks = Effect.fn("SpacetimeRelay.registerHooks")(function* (conn: DbConnection) {
    const [key, hold] = yield* Effect.all([hookKey, readHold]).pipe(
      Effect.mapError((cause) => new SpacetimeCallError({ operation: "set_hook_endpoint", cause })),
    );
    yield* call("set_hook_endpoint", () => conn.reducers.setHookEndpoint({ key, hold }));
  });

  const runJob = (conn: DbConnection, job: Exclude<Job, typeof HOOKS>) => {
    if (job._tag === "status") return reportStatus(conn);
    if (job._tag === "claim") return claimLegacyLinks(conn);
    // Unlinked environments have nobody to publish to; linking queues a sync.
    if (conn.db.environmentLinks.count() === 0n) return Effect.void;
    if (job._tag === "revoke") return revokeLinks(conn);
    return job._tag === "sync" ? syncAll(conn) : publishThread(conn, job.threadId);
  };

  // The SDK never settles a call on a half-open socket (a laptop sleep, a NAT
  // drop), so one the live connection does not answer closes it, and the
  // connect loop reconnects.
  const closeIfUnanswered =
    (conn: DbConnection) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (isUnanswered(error) && conn === connection) closeConnection?.();
          }),
        ),
      );

  const processJob = Effect.fn("SpacetimeRelay.processJob")((job: Job) => {
    if (job._tag === "thread" && loaded === null) {
      missed.add(job.threadId);
      return Effect.void;
    }
    const conn = connection;
    if (!conn) return Effect.void;
    const run = (job._tag === "hooks" ? registerHooks(conn) : runJob(conn, job)).pipe(
      closeIfUnanswered(conn),
    );
    if (job !== STATUS && job !== REVOKE && job !== CLAIM && job !== HOOKS) return run;
    return run.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) unfinished.add(job);
          else unfinished.delete(job);
        }),
      ),
    );
  });

  // Mints the one-time credential a device redeems over the tunnel, bound to
  // its key.
  // A reconnect queues its open requests again, so one queued by a dropped
  // connection is skipped rather than answered on a dead socket.
  const answerConnect = Effect.fn("SpacetimeRelay.answerConnect")(function* (
    conn: DbConnection,
    request: IncomingConnectRequest,
  ) {
    if (conn !== connection) return;
    const accounts = new Set(
      Array.from(conn.db.environmentAccounts.iter())
        .filter((row) => row.remote)
        .map((row) => row.subject),
    );
    if (connectRefused || !connectRequestAnswerable(request, accounts)) {
      return yield* Effect.logWarning("Ignored a connect request", { id: String(request.id) });
    }
    const issued = yield* mintConnectCredential(request.thumbprint).pipe(
      Effect.provideService(EnvironmentAuth.EnvironmentAuth, environmentAuth),
      Effect.provideService(ServerSettings.ServerSettingsService, serverSettings),
    );
    yield* call("answer_connect", () =>
      conn.reducers.answerConnect({ id: request.id, credential: issued.credential }),
    );
  });

  const consumeConnectRequests = Queue.take(connectRequests).pipe(
    Effect.flatMap(({ conn, request }) =>
      answerConnect(conn, request).pipe(
        closeIfUnanswered(conn),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not answer a connect request", { cause: Cause.pretty(cause) }),
        ),
      ),
    ),
    Effect.forever,
  );

  const consumeJobs = Queue.take(jobs).pipe(
    Effect.tap((job) =>
      Effect.sync(() => {
        pending.delete(jobKey(job));
      }),
    ),
    Effect.flatMap((job) =>
      processJob(job).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Spacetime agent activity publish failed", {
            job: job._tag,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
    ),
    Effect.forever,
  );

  const connected = Effect.suspend(() =>
    connection
      ? Effect.succeed(connection)
      : Effect.fail(
          new SpacetimeLinkUnavailableError({
            message: "This environment is not connected to Live agents yet.",
          }),
        ),
  );

  // The module words its own refusals for people; anything else names the call.
  const rejected =
    (operation: string) => (error: SpacetimeLinkUnavailableError | SpacetimeCallError) =>
      error._tag === "SpacetimeLinkUnavailableError"
        ? error
        : new SpacetimeLinkUnavailableError({
            message:
              error.cause instanceof SenderError
                ? error.cause.message
                : `Live agents refused ${operation}: ${callErrorMessage(error)}`,
          });

  // The row watchers update `environmentState` a moment later, so a call's
  // own changes are read in before it returns: an unlink answers unlinked.
  const callConnected = (operation: string, run: (conn: DbConnection) => Promise<void>) =>
    connected.pipe(
      Effect.flatMap((conn) =>
        call(operation, () => run(conn)).pipe(
          closeIfUnanswered(conn),
          Effect.andThen(
            Effect.suspend(() =>
              loaded === conn
                ? SubscriptionRef.set(environmentState, readEnvironment(conn, hookRoute))
                : Effect.void,
            ),
          ),
        ),
      ),
      Effect.mapError(rejected(operation)),
    );

  // Shutdown must release the tunnel even while the live connection is down
  // or never came up (a launcher trial stopped before activation).
  const releaseTunnel = (off: boolean) =>
    Effect.suspend(() =>
      connection
        ? callConnected("release_tunnel", (conn) => conn.reducers.releaseTunnel({ off }))
        : provideEnvironment(
            withEnvironmentConnection(target, ({ conn }) =>
              call("release_tunnel", () => conn.reducers.releaseTunnel({ off })),
            ),
          ).pipe(Effect.mapError(rejected("release_tunnel"))),
    );

  const createLinkCode = Effect.fn("SpacetimeRelay.createLinkCode")(function* (
    sessionId: AuthSessionId,
    remote: boolean,
  ) {
    if (connectRefused) return yield* connectRefused;
    yield* wanted.open;
    yield* SubscriptionRef.changes(environmentState).pipe(
      Stream.filter((state) => state.connected),
      Stream.runHead,
      Effect.timeoutOption("20 seconds"),
    );
    const conn = yield* connected;
    return yield* provideEnvironment(
      offerLinkCode(conn, { session: sessionTag(sessionId), remote }),
    ).pipe(
      closeIfUnanswered(conn),
      Effect.tapError((error) =>
        Effect.logWarning("Spacetime refused a link offer", safeFailure(error)),
      ),
      Effect.mapError(rejected("offer_link")),
    );
  });

  // Drops every link and turns the tunnel off over a short connection, then
  // forgets the environment was linked. A failure is tried again next start.
  const unlinkForPolicy = provideEnvironment(
    withEnvironmentConnection(target, ({ conn }) =>
      call("forget_links", () => conn.reducers.forgetLinks({})).pipe(
        Effect.andThen(call("release_tunnel", () => conn.reducers.releaseTunnel({ off: true }))),
      ),
    ),
  ).pipe(
    Effect.andThen(secrets.remove(LINKED_SECRET)),
    Effect.andThen(secrets.remove(LINKED_ACCOUNT_SECRET)),
    Effect.andThen(secrets.remove(HOLD_WEBHOOKS_SECRET)),
    Effect.andThen(Effect.logInfo("Unlinked T3 Connect: the managed policy turns it off")),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not unlink T3 Connect under the managed policy", {
        cause: Cause.pretty(cause),
      }),
    ),
  );

  const start = Effect.fn("SpacetimeRelay.start")(function* () {
    const linkedBefore = yield* secrets.get(LINKED_SECRET).pipe(Effect.orElseSucceed(Option.none));
    if (connectRefused) {
      if (Option.isSome(linkedBefore)) yield* forkParked(unlinkForPolicy);
      return;
    }
    // An environment from the Worker relay connects to claim its old links.
    const legacyKey = yield* provideEnvironment(readLegacyKey);
    if (Option.isSome(linkedBefore) || Option.isSome(legacyKey)) yield* wanted.open;
    yield* forkParked(wanted.await.pipe(Effect.andThen(connectLoop)));
    // Keeps the marker in step with the links this connection sees.
    yield* forkParked(
      SubscriptionRef.changes(environmentState).pipe(
        Stream.filter((state) => state.connected),
        Stream.map((state) => state.linked),
        Stream.changes,
        Stream.runForEach((linked) =>
          (linked
            ? secrets.set(LINKED_SECRET, new Uint8Array([1]))
            : secrets
                .remove(LINKED_SECRET)
                // The module stopped holding when the last link went.
                .pipe(Effect.andThen(secrets.remove(HOLD_WEBHOOKS_SECRET)))
          ).pipe(Effect.ignore),
        ),
      ),
    );
    // And the linked account, which telemetry reads at startup.
    yield* forkParked(
      SubscriptionRef.changes(environmentState).pipe(
        Stream.filter((state) => state.connected),
        Stream.map((state) => state.account),
        Stream.changes,
        Stream.runForEach((account) =>
          (account
            ? secrets.set(LINKED_ACCOUNT_SECRET, new TextEncoder().encode(account))
            : secrets.remove(LINKED_ACCOUNT_SECRET)
          ).pipe(Effect.ignore),
        ),
      ),
    );
    yield* forkParked(consumeJobs);
    yield* forkParked(consumeConnectRequests);
    yield* forkParked(
      Stream.runForEach(threadManagement.streamDomainEvents, (event) =>
        shouldPublishAgentAwarenessEvent(event)
          ? Effect.sync(() => enqueue({ _tag: "thread", threadId: event.threadId }))
          : Effect.void,
      ),
    );
    yield* forkParked(
      Stream.runForEach(sessionStore.streamChanges, (change) =>
        change.type === "clientRemoved" ? Effect.sync(() => enqueue(REVOKE)) : Effect.void,
      ),
    );
  });

  return {
    createLinkCode,
    environment: SubscriptionRef.get(environmentState),
    environmentChanges: SubscriptionRef.changes(environmentState),
    requestTunnel: (originPort: number, originHost: string) =>
      connectRefused
        ? Effect.fail(connectRefused)
        : callConnected("request_tunnel", (conn) =>
            // Records a paid T3 Chat plan that lifts the account's cap; without
            // it the cap stays as last recorded.
            conn.procedures
              .refreshTunnelPlan({})
              .catch(() => undefined)
              .then(() => conn.reducers.requestTunnel({ originPort, originHost })),
          ),
    releaseTunnel,
    // Like `releaseTunnel`, over a short connection while the live one is down
    // (or never opens, under a policy without T3 Connect).
    forgetLinks: Effect.suspend(() =>
      connection
        ? callConnected("forget_links", (conn) => conn.reducers.forgetLinks({}))
        : provideEnvironment(
            withEnvironmentConnection(target, ({ conn }) =>
              call("forget_links", () => conn.reducers.forgetLinks({})),
            ),
          ).pipe(Effect.mapError(rejected("forget_links"))),
    ),
    reportTunnelConnected: (connected: boolean) =>
      Effect.sync(() => {
        tunnelConnected = connected;
        enqueue(STATUS);
      }),
    heldHooks: Stream.fromQueue(heldHooks),
    ackHeldHook: (id: bigint) =>
      callConnected("ack_held_hook", (conn) => conn.reducers.ackHeldHook({ id })).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not acknowledge a held webhook", { reason: error.message }),
        ),
      ),
    heldHookPending: (id: bigint) =>
      Effect.sync(
        () =>
          !connection ||
          Array.from(connection.db.myHeldHooks.iter()).some((hook) => hook.id === id),
      ),
    setHoldWebhooks: Effect.fn("SpacetimeRelay.setHoldWebhooks")(function* (hold: boolean) {
      yield* secrets.set(HOLD_WEBHOOKS_SECRET, new TextEncoder().encode(String(hold)));
      // Without a connection, the next connect sends it.
      if (!connection) return;
      const key = yield* hookKey;
      yield* callConnected("set_hook_endpoint", (conn) =>
        conn.reducers.setHookEndpoint({ key, hold }),
      );
    }),
    connect: wanted.open.pipe(Effect.asVoid),
    start,
  };
});

export const layer = Layer.effect(SpacetimeRelay, make);
