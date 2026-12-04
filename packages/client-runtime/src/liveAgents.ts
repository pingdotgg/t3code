import { EnvironmentId, ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { RelayManagedEndpoint } from "@t3tools/contracts/relay";
import { DbConnection, tables } from "@t3tools/spacetime-relay/bindings";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  type ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
} from "./connection/model.ts";
import { translatableDetail } from "./errors/translatable.ts";
import type { ManagedRelaySession } from "./relay/managedRelayState.ts";

// The web sidebar's thread status pills, so a thread reads the same in both places.
const LIVE_AGENT_PHASE_LABELS: Record<string, string> = {
  starting: msg("Connecting"),
  running: msg("Working"),
  waiting_for_approval: msg("Pending Approval"),
  waiting_for_input: msg("Awaiting Input"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  stale: msg("Stale"),
};

export function liveAgentPhaseLabel(phase: string, resolve: M = mFallback): string {
  const label = LIVE_AGENT_PHASE_LABELS[phase];
  return label ? resolve(label) : phase;
}

/** How long anything waiting on Live agents waits before giving up. */
export const LIVE_AGENTS_GIVE_UP_MS = 15_000;

// A socket that closes mid-handshake or mid-call never settles a call on its own.
const giveUpOnLiveAgents = Effect.timeoutOrElse({
  duration: LIVE_AGENTS_GIVE_UP_MS,
  orElse: () =>
    Effect.fail(
      new ConnectionTransientError({
        reason: "relay-unavailable",
        ...translatableDetail(msg("Live agents did not respond. Try again.")),
        hop: "relay",
      }),
    ),
});

/**
 * A reducer call on a Live agents panel's own connection. The SDK never
 * settles a call whose socket drops, so give up like `callLiveAgents` does.
 */
export const settleLiveAgentsCall = <A>(call: Promise<A>): Promise<A> =>
  Effect.runPromise(
    Effect.tryPromise({ try: () => call, catch: liveAgentsFailure }).pipe(giveUpOnLiveAgents),
  );

interface PanelMachineRow {
  readonly identity: { toHexString(): string };
  readonly environmentId: string;
}

interface PanelActivityRow {
  readonly environment: { toHexString(): string };
  readonly updatedAt: { readonly microsSinceUnixEpoch: bigint };
}

/**
 * What a Live agents panel lists from its connection's rows: linked machines by
 * environment id, the linked machines this client has no entry for (they still
 * need a way to unlink), and agents newest first with the machine they run on.
 */
export function liveAgentsPanelRows<
  Machine extends PanelMachineRow,
  Activity extends PanelActivityRow,
>(input: {
  readonly machines: ReadonlyArray<Machine>;
  readonly activity: ReadonlyArray<Activity>;
  readonly localEnvironmentIds: ReadonlySet<string>;
}) {
  const byIdentity = new Map(
    input.machines.map((machine) => [machine.identity.toHexString(), machine]),
  );
  return {
    linkedById: new Map(input.machines.map((machine) => [machine.environmentId, machine])),
    unreachable: input.machines.filter(
      (machine) => !input.localEnvironmentIds.has(machine.environmentId),
    ),
    activity: [...input.activity]
      .sort((left, right) =>
        Number(right.updatedAt.microsSinceUnixEpoch - left.updatedAt.microsSinceUnixEpoch),
      )
      .map((item) => ({ item, machine: byIdentity.get(item.environment.toHexString()) ?? null })),
  };
}

/**
 * A panel row's `online` is the machine's own connection to T3 Connect, not
 * whether remote access reaches it, which environment lists call online.
 */
export const linkedMachineStatus = (
  machine: { readonly online: boolean },
  resolve: M = mFallback,
) =>
  machine.online
    ? resolve(msg("Linked · connected to T3 Connect"))
    : resolve(msg("Linked · not connected to T3 Connect"));

/**
 * What remote access means for a linked machine now. `remote` is whether T3
 * Connect lists an endpoint for this account, which a machine that is merely
 * down keeps.
 */
export function linkedMachineRemoteAccessNote(
  machine: { readonly online: boolean },
  remote: boolean,
  label: string,
  resolve: M = mFallback,
): string {
  if (!remote) {
    return resolve(
      msg`Remote access is off. Turn it on in ${{ label }}'s Settings → Sharing & access.`,
    );
  }
  return machine.online
    ? resolve(msg("Remote access is on: reach it through T3 Connect from anywhere."))
    : resolve(
        msg("Remote access is on, but T3 Connect can't reach this machine until it reconnects."),
      );
}

/** Whose links a Live agents panel shows, or null when there is no account to mention. */
export function liveAgentsScopeNote(
  signedIn: boolean,
  cloudConfigured: boolean,
  resolve: M = mFallback,
): string | null {
  if (signedIn) return resolve(msg("Links follow your T3 Connect account on every device."));
  return cloudConfigured
    ? resolve(
        msg(
          "Links made while signed out stay on this device. Sign in to T3 Connect for links that follow your account.",
        ),
      )
    : null;
}

const isConnectionBlockedError = Schema.is(ConnectionBlockedError);
const isConnectionTransientError = Schema.is(ConnectionTransientError);

/**
 * Why a Live agents panel has no rows yet, or null once its subscription is
 * ready. `stalled` is set once the panel waited `LIVE_AGENTS_GIVE_UP_MS`;
 * `retry` says the panel should offer to reconnect.
 */
export function liveAgentsPanelNote(
  connection: {
    readonly ready: boolean;
    readonly connectionError: Error | undefined;
    readonly stalled: boolean;
  },
  resolve: M = mFallback,
): { readonly text: string; readonly retry: boolean } | null {
  if (connection.ready) return null;
  const error = connection.connectionError;
  if (error) {
    // Only this module's own errors say why; a transport error names internals.
    return {
      text:
        isConnectionBlockedError(error) || isConnectionTransientError(error)
          ? resolve(msg`Could not reach Live agents: ${{ message: error.message }}`)
          : resolve(msg("Could not reach Live agents. Check your connection and try again.")),
      retry: true,
    };
  }
  return connection.stalled
    ? { text: resolve(msg("Live agents did not respond.")), retry: true }
    : { text: resolve(msg("Connecting…")), retry: false };
}

/** The signed-in account's Clerk session token, which Spacetime maps to the account identity. */
const readAccountToken = Effect.fn("LiveAgents.readAccountToken")(function* (
  session: ManagedRelaySession | null,
) {
  if (!session) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("Sign in to T3 Connect first.")),
      hop: "relay",
    });
  }
  const token = yield* session
    .readClerkSessionToken()
    .pipe(
      Effect.mapError(
        (error) =>
          new ConnectionTransientError({ reason: "network", detail: error.message, hop: "relay" }),
      ),
    );
  // Connecting without it would mint a throwaway identity with no links.
  if (!token) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The T3 Connect session token is unavailable.")),
      hop: "relay",
    });
  }
  return token;
});

/**
 * The token a Live agents connection opens with. Links belong to the signed-in
 * account's identity, else this device's. A Clerk session token expires within
 * a minute, so reconnects ask for a new one; the device's token doesn't expire.
 */
export async function readLiveAgentsAuth(
  session: ManagedRelaySession | null,
  readDeviceToken: () => string | undefined,
) {
  if (!session) return { token: readDeviceToken(), refresh: undefined };
  const refresh = () => Effect.runPromise(readAccountToken(session));
  return { token: await refresh(), refresh };
}

/**
 * Builds the connection a client hands to `SpacetimeDBProvider` for Live
 * agents, as the current identity. After signing in or out, build again and
 * pass the result to `reconnect`. Only the device's server-issued token is
 * ever stored.
 */
export function makeLiveAgentsConnection(options: {
  readonly url: string;
  /** Defaults to `t3-relay`. */
  readonly database: string | null;
  readonly readSession: () => ManagedRelaySession | null;
  /**
   * This device's stored token under `key`, one per server and database: a
   * token from another server fails to verify and would strand the device.
   * Keys use only letters, digits, `.`, `-` and `_`, as keychains require.
   */
  readonly readToken: (key: string) => string | undefined;
  readonly writeToken: (key: string, token: string) => void;
}) {
  const database = options.database ?? "t3-relay";
  const key = `${options.url}/${database}`.replace(/[^A-Za-z0-9._-]/g, "_");
  return async () => {
    const auth = await readLiveAgentsAuth(options.readSession(), () => options.readToken(key));
    const builder = DbConnection.builder()
      .withUri(options.url)
      .withDatabaseName(database)
      .withToken(auth.token);
    return auth.refresh
      ? builder.withTokenProvider(auth.refresh)
      : builder.onConnect((_conn, _identity, token) => options.writeToken(key, token));
  };
}

/**
 * Connects just long enough to run `call`, for work that cannot wait on the
 * Live agents panel's connection. `token` is the account's Clerk session token
 * for calls that act as the account; omit it for a throwaway identity.
 */
export const callLiveAgents = <A>(
  options: { readonly url: string; readonly database: string | null; readonly token?: string },
  call: (conn: DbConnection) => Promise<A>,
) =>
  Effect.callback<A, ConnectionTransientError>((resume) => {
    const fail = (cause: unknown) => resume(Effect.fail(liveAgentsFailure(cause)));
    const conn = DbConnection.builder()
      .withUri(options.url)
      .withDatabaseName(options.database ?? "t3-relay")
      .withToken(options.token)
      // One call gains nothing from compression, and Hermes cannot inflate gzip.
      .withCompression("none")
      .onConnect((connected) => {
        call(connected)
          .then((value) => resume(Effect.succeed(value)), fail)
          .finally(() => connected.disconnect());
      })
      .onConnectError(() => resume(Effect.fail(liveAgentsUnreachable())))
      .build();
    return Effect.sync(() => conn.disconnect());
  }).pipe(giveUpOnLiveAgents);

/** `callLiveAgents` as the signed-in account; fails while signed out. */
export const callAsAccount = <A>(
  options: {
    readonly url: string;
    readonly database: string | null;
    readonly readSession: () => ManagedRelaySession | null;
  },
  call: (conn: DbConnection) => Promise<A>,
) =>
  Effect.suspend(() => readAccountToken(options.readSession())).pipe(
    Effect.flatMap((token) =>
      callLiveAgents({ url: options.url, database: options.database, token }, call),
    ),
  );

/** A one-time credential from a machine for this device's key, and where to redeem it. */
export interface ConnectCredential {
  readonly endpoint: RelayManagedEndpoint;
  readonly credential: string;
}

const CONNECT_TIMEOUT_MS = 20_000;

// What a refused `request_connect` means for the connection. Each names the
// hop it failed at, so a T3 Connect refusal never stops retries of direct routes.
function connectRefusal(cause: unknown): ConnectionAttemptError {
  const message = String(cause);
  if (message.includes("sign in again")) {
    return new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("Sign in to T3 Connect again to connect.")),
      hop: "relay",
    });
  }
  if (message.includes("not linked")) {
    return new ConnectionBlockedError({
      reason: "permission",
      ...translatableDetail(msg("This machine isn't linked to your account for T3 Connect.")),
      hop: "relay",
      failureCause: "not_linked",
    });
  }
  if (message.includes("offline")) {
    return new ConnectionTransientError({
      reason: "remote-unavailable",
      ...translatableDetail(msg("The machine is offline.")),
      hop: "tunnel",
      failureCause: "tunnel_down",
    });
  }
  if (message.includes("still starting")) {
    return new ConnectionTransientError({
      reason: "remote-unavailable",
      ...translatableDetail(
        msg("Remote access is still starting on this machine. Try again shortly."),
      ),
      hop: "tunnel",
      failureCause: "tunnel_pending",
    });
  }
  // The module refused the request itself; asking again won't help.
  if (/invalid (thumbprint|nonce)/.test(message)) {
    return new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(
        msg("T3 Connect refused this device's connect request. Update T3 Code."),
      ),
      hop: "relay",
    });
  }
  return new ConnectionTransientError({
    reason: "relay-unavailable",
    ...(cause instanceof Error && cause.message
      ? { detail: cause.message }
      : translatableDetail(msg("Could not reach T3 Connect."))),
    hop: "relay",
    failureCause: "relay_error",
  });
}

/**
 * Asks a linked machine for a credential bound to this device's key. An
 * account's devices share one identity, so each finds its answer by `nonce`.
 * Always a new connection: the module only takes a Clerk session token issued
 * within the last two minutes.
 */
const requestConnectCredential = (options: {
  readonly url: string;
  readonly database: string | null;
  readonly token: string;
  readonly environmentId: EnvironmentId;
  readonly thumbprint: string;
  readonly nonce: string;
}) =>
  Effect.callback<ConnectCredential, ConnectionAttemptError>((resume) => {
    let settled = false;
    const settle = (result: Effect.Effect<ConnectCredential, ConnectionAttemptError>) => {
      if (settled) return;
      settled = true;
      resume(result);
    };
    const conn = DbConnection.builder()
      .withUri(options.url)
      .withDatabaseName(options.database ?? "t3-relay")
      .withToken(options.token)
      .withCompression("none")
      .onConnect((connected) => {
        // Success closes the connection once the answer is dropped; a failure closes it now.
        const fail = (error: ConnectionAttemptError) => {
          if (settled) return;
          settled = true;
          connected.disconnect();
          resume(Effect.fail(error));
        };
        let endpoint: RelayManagedEndpoint | null = null;
        connected.db.myConnectAnswers.onInsert((_ctx, answer) => {
          if (answer.nonce !== options.nonce || !endpoint) return;
          settle(Effect.succeed({ endpoint, credential: answer.credential }));
          void connected.reducers
            .dropConnectRequest({ id: answer.id })
            .catch(() => {})
            .finally(() => connected.disconnect());
        });
        connected
          .subscriptionBuilder()
          .onApplied(() => {
            const machine = readLinkedMachines(connected).find(
              (candidate) => candidate.environmentId === options.environmentId,
            );
            endpoint = machine?.endpoint ?? null;
            if (!machine) {
              fail(connectRefusal("not linked"));
              return;
            }
            // Linked, but without remote access for this account; waiting won't
            // change that. A machine that is merely down keeps its endpoint.
            if (!endpoint) {
              fail(
                new ConnectionBlockedError({
                  reason: "permission",
                  ...translatableDetail(
                    msg(
                      "Remote access is off on this machine. Turn it on in its Settings → Sharing & access.",
                    ),
                  ),
                  hop: "tunnel",
                  failureCause: "tunnel_not_enabled",
                }),
              );
              return;
            }
            connected.reducers
              .requestConnect({
                machine: machine.identity,
                nonce: options.nonce,
                thumbprint: options.thumbprint,
              })
              .catch((cause: unknown) => fail(connectRefusal(cause)));
          })
          .onError((ctx) => fail(connectRefusal(ctx.event)))
          .subscribe([
            tables.myEnvironments,
            tables.myEnvironmentEndpoints,
            tables.myEnvironmentStatus,
            tables.myConnectAnswers,
          ]);
      })
      .onConnectError(() => settle(Effect.fail(liveAgentsUnreachable())))
      .onDisconnect(() =>
        settle(
          Effect.fail(
            new ConnectionTransientError({
              reason: "relay-unavailable",
              ...translatableDetail(msg("Lost the connection to T3 Connect.")),
              hop: "relay",
            }),
          ),
        ),
      )
      .build();
    return Effect.sync(() => conn.disconnect());
  }).pipe(
    Effect.timeoutOrElse({
      duration: CONNECT_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new ConnectionTransientError({
            reason: "timeout",
            ...translatableDetail(msg("The machine did not answer the connect request.")),
            hop: "server",
            via: "relay",
            failureCause: "timeout",
          }),
        ),
    }),
  );

/** A machine's Spacetime identity, the key `unlinkEnvironment` takes. */
export type LinkedEnvironmentIdentity = Parameters<
  DbConnection["reducers"]["unlinkEnvironment"]
>[0]["environment"];

/** What a machine the account may connect to last reported about itself. */
export interface LinkedMachineStatus {
  /** Connected to Spacetime, with its tunnel ready and its connector up. */
  readonly online: boolean;
  /** Null when it doesn't parse or names another environment. */
  readonly descriptor: ExecutionEnvironmentDescriptor | null;
  readonly reportedAt: string;
}

/** A machine linked to the signed-in account. */
export interface LinkedMachine {
  readonly identity: LinkedEnvironmentIdentity;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Set while remote access is on for the account; `status.online` says whether it's reachable now. */
  readonly endpoint: RelayManagedEndpoint | null;
  /** Null until a machine the account may connect to reports. */
  readonly status: LinkedMachineStatus | null;
  /** When the account first linked it, where the list includes `my_links`. */
  readonly linkedAt: string | null;
}

/** Where T3 Connect reaches a linked machine: its tunnel's host. */
export function linkedMachineEndpointLabel(
  { endpoint }: Pick<LinkedMachine, "endpoint">,
  resolve: M = mFallback,
): string {
  if (!endpoint) return resolve(msg("Not reachable through T3 Connect"));
  // Without the scheme or path; Hermes has no `URL.canParse`.
  const host = endpoint.httpBaseUrl.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
  return endpoint.providerKind === "cloudflare_tunnel"
    ? resolve(msg`Managed tunnel · ${{ host }}`)
    : host;
}

/** When the account linked a machine, and where T3 Connect reaches it. */
export function linkedMachineSubtitle(
  machine: Pick<LinkedMachine, "endpoint" | "linkedAt">,
  locale: string | undefined,
  resolve: M = mFallback,
): string {
  const endpoint = linkedMachineEndpointLabel(machine, resolve);
  if (!machine.linkedAt) return endpoint;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(
    Date.parse(machine.linkedAt),
  );
  return resolve(msg`Linked ${{ date }} · ${{ endpoint }}`);
}

/** A linked machine with remote access on for the account. */
export interface LinkedEnvironment extends LinkedMachine {
  readonly endpoint: RelayManagedEndpoint;
}

const decodeEndpoint = Schema.decodeUnknownOption(RelayManagedEndpoint);
const decodeDescriptor = Schema.decodeUnknownOption(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);

function readLinkedMachines(conn: DbConnection): ReadonlyArray<LinkedMachine> {
  const endpoints = new Map(
    Array.from(conn.db.myEnvironmentEndpoints.iter(), (row) => [
      row.environment.toHexString(),
      Option.getOrNull(decodeEndpoint(row)),
    ]),
  );
  const statuses = new Map(
    Array.from(conn.db.myEnvironmentStatus.iter(), (row) => [row.environment.toHexString(), row]),
  );
  const linkedAt = new Map(
    Array.from(conn.db.myLinks.iter(), (row) => [
      row.environment.toHexString(),
      row.linkedAt.toDate().toISOString(),
    ]),
  );
  const machines = Array.from(conn.db.myEnvironments.iter(), (row) => {
    const environmentId = EnvironmentId.make(row.environmentId);
    const status = statuses.get(row.identity.toHexString());
    const descriptor = status ? Option.getOrNull(decodeDescriptor(status.descriptor)) : null;
    return {
      identity: row.identity,
      environmentId,
      label: row.label,
      endpoint: endpoints.get(row.identity.toHexString()) ?? null,
      linkedAt: linkedAt.get(row.identity.toHexString()) ?? null,
      status: status
        ? {
            online: status.online,
            descriptor: descriptor?.environmentId === environmentId ? descriptor : null,
            reportedAt: status.updatedAt.toDate().toISOString(),
          }
        : null,
    };
  });
  // Cache iteration order is not stable; a fixed order keeps equal lists equal.
  return machines.sort((left, right) => left.environmentId.localeCompare(right.environmentId));
}

interface WatchedTable {
  onInsert(callback: () => void): void;
  onDelete(callback: () => void): void;
  onUpdate?(callback: () => void): void;
}

/** Emits the account's linked machines on every change until interrupted or disconnected. */
const watchLinkedMachines = (options: {
  readonly url: string;
  readonly database: string | null;
  readonly token: string;
}) =>
  Stream.callback<ReadonlyArray<LinkedMachine>, ConnectionTransientError>((queue) => {
    const fail = (cause: unknown) =>
      Queue.failCauseUnsafe(queue, Cause.fail(liveAgentsFailure(cause)));
    const unreachable = () => Queue.failCauseUnsafe(queue, Cause.fail(liveAgentsUnreachable()));
    // Rows arriving with the initial subscription are one snapshot, not many.
    let applied = false;
    return Effect.acquireRelease(
      Effect.sync(() => {
        return (
          DbConnection.builder()
            .withUri(options.url)
            .withDatabaseName(options.database ?? "t3-relay")
            .withToken(options.token)
            // Hermes has no DecompressionStream, and these rows are tiny.
            .withCompression("none")
            .onConnect((conn) => {
              // Presence and last-seen updates touch these rows constantly; only
              // a change to what clients list or connect to is worth emitting.
              let lastKey: string | null = null;
              const emit = () => {
                if (!applied) return;
                const machines = readLinkedMachines(conn);
                const key = machines
                  .map((machine) =>
                    [
                      machine.identity.toHexString(),
                      machine.environmentId,
                      machine.label,
                      machine.endpoint?.httpBaseUrl,
                      machine.endpoint?.wsBaseUrl,
                      machine.endpoint?.providerKind,
                      machine.status?.online,
                      machine.status?.reportedAt,
                      machine.linkedAt,
                    ].join("\n"),
                  )
                  .join("\n\n");
                if (key === lastKey) return;
                lastKey = key;
                Queue.offerUnsafe(queue, machines);
              };
              const watch = (table: WatchedTable) => {
                table.onInsert(emit);
                table.onDelete(emit);
                table.onUpdate?.(emit);
              };
              watch(conn.db.myEnvironments);
              watch(conn.db.myEnvironmentEndpoints);
              watch(conn.db.myEnvironmentStatus);
              watch(conn.db.myLinks);
              conn
                .subscriptionBuilder()
                .onApplied(() => {
                  applied = true;
                  emit();
                })
                .onError((ctx) => {
                  fail(ctx.event);
                })
                .subscribe([
                  tables.myEnvironments,
                  tables.myEnvironmentEndpoints,
                  tables.myEnvironmentStatus,
                  tables.myLinks,
                ]);
            })
            .onConnectError(() => {
              unreachable();
            })
            .onDisconnect((_ctx, error) => {
              if (error) unreachable();
              else fail(new Error("Disconnected from Live agents."));
            })
            .build()
        );
      }),
      (conn) => Effect.sync(() => conn.disconnect()),
    ).pipe(
      // A socket stalled mid-handshake never fails on its own.
      Effect.andThen(
        Effect.sleep(LIVE_AGENTS_GIVE_UP_MS).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (!applied) fail(new Error("Live agents did not respond. Try again."));
            }),
          ),
          Effect.forkScoped,
        ),
      ),
    );
  });

// A failed or dropped socket: the SDK's text names internals like a Java
// exception or a loopback address, so users get a plain message instead.
const liveAgentsUnreachable = () =>
  new ConnectionTransientError({
    reason: "relay-unavailable",
    ...translatableDetail(msg("Could not reach T3 Connect. Check your connection and try again.")),
    hop: "relay",
  });

// An error whose text is meant to be read, such as the module refusing a call.
function liveAgentsFailure(cause: unknown): ConnectionTransientError {
  return new ConnectionTransientError({
    reason: "relay-unavailable",
    ...(cause instanceof Error && cause.message
      ? { detail: cause.message }
      : translatableDetail(msg("Could not reach Live agents."))),
    hop: "relay",
  });
}

/**
 * The signed-in account's linked machines, over Spacetime as the account.
 * Clients list and connect to machines from `watch`; linking and unlinking
 * act on the same rows.
 */
export class LinkedEnvironments extends Context.Service<
  LinkedEnvironments,
  {
    /** Every linked machine, re-emitted on every change. Fails when disconnected. */
    readonly watch: Stream.Stream<ReadonlyArray<LinkedMachine>, ConnectionAttemptError>;
    /** Redeems a machine's link code for the signed-in account. */
    readonly link: (code: string) => Effect.Effect<void, ConnectionAttemptError>;
    readonly unlink: (
      identity: LinkedEnvironmentIdentity,
    ) => Effect.Effect<void, ConnectionAttemptError>;
    /** A one-time credential from a linked machine, bound to the key `thumbprint` names. */
    readonly connect: (
      environmentId: EnvironmentId,
      thumbprint: string,
    ) => Effect.Effect<ConnectCredential, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/liveAgents/LinkedEnvironments") {}

/** `url` is null when T3CODE_SPACETIME_URL is unset: nothing is linked then. */
export const linkedEnvironmentsLayer = (options: {
  readonly url: string | null;
  readonly database: string | null;
  readonly readSession: () => ManagedRelaySession | null;
}) => {
  const { url, database } = options;
  if (url === null) {
    const unconfigured = Effect.fail(
      new ConnectionBlockedError({
        reason: "configuration",
        detail: "T3CODE_SPACETIME_URL is not configured.",
        hop: "relay",
      }),
    );
    return Layer.succeed(
      LinkedEnvironments,
      LinkedEnvironments.of({
        watch: Stream.succeed([]),
        link: Effect.fn("LinkedEnvironments.link")(() => unconfigured),
        unlink: Effect.fn("LinkedEnvironments.unlink")(() => unconfigured),
        connect: Effect.fn("LinkedEnvironments.connect")(() => unconfigured),
      }),
    );
  }
  const asAccount = <A>(call: (conn: DbConnection) => Promise<A>) =>
    callAsAccount({ url, database, readSession: options.readSession }, call);
  return Layer.succeed(
    LinkedEnvironments,
    LinkedEnvironments.of({
      watch: Stream.unwrap(
        Effect.suspend(() => readAccountToken(options.readSession())).pipe(
          Effect.map((token) => watchLinkedMachines({ url, database, token })),
        ),
      ),
      link: Effect.fn("LinkedEnvironments.link")((code: string) =>
        asAccount((conn) => conn.reducers.acceptLink({ code })),
      ),
      unlink: Effect.fn("LinkedEnvironments.unlink")((identity: LinkedEnvironmentIdentity) =>
        asAccount((conn) => conn.reducers.unlinkEnvironment({ environment: identity })),
      ),
      connect: Effect.fn("LinkedEnvironments.connect")(function* (
        environmentId: EnvironmentId,
        thumbprint: string,
      ) {
        const token = yield* readAccountToken(options.readSession());
        const nonce = `${yield* Clock.currentTimeMillis}-${yield* Random.nextInt}`;
        return yield* requestConnectCredential({
          url,
          database,
          token,
          environmentId,
          thumbprint,
          nonce,
        });
      }),
    }),
  );
};
