import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthStandardClientScopes,
  AuthTokenExchangeGrantType,
  type AuthEnvironmentScope,
  type AuthGrantScope,
  type AuthMcpClientAccess,
  type AuthSessionId,
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
  EnvironmentHttpApi,
  EnvironmentId,
  type EnvironmentMachineKind,
  isEnvironmentMachineKind,
  resolveEnvironmentMachineKind,
  type SharedSshEnvironmentSummary,
  SshBridgeId,
  SshBridgePeerTokenId,
  type SshBridgeClientPairingResult,
  type SshBridgePeerPairingResult,
  type SshBridgePeerTokenSummary,
  type SshBridgeTicketResult,
  type SshEnvironmentAddInput,
  type SshEnvironmentConnectInput,
  SshEnvironmentError,
  type SshEnvironmentStatus,
  type SshEnvironmentSummary,
} from "@t3tools/contracts";
import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SshAuth from "@t3tools/ssh/auth";
import { discoverSshHosts } from "@t3tools/ssh/config";
import { SshPasswordPromptError } from "@t3tools/ssh/errors";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SshBridgeTickets from "./SshBridgeTickets.ts";

const RemoteHostHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.auth)
  .annotateMerge(EnvironmentHttpApi.annotations);

const IDLE_TUNNEL_GRACE_MS = 15 * 60_000;
const IDLE_SWEEP_INTERVAL = Duration.minutes(1);
const PEER_TOKEN_LAST_USED_MIN_INTERVAL_MS = 60_000;
const HOST_CLIENT_LABEL_PREFIX = "T3 Code SSH Host · ";

interface SshEnvironmentRow {
  readonly id: string;
  readonly alias: string;
  readonly hostname: string;
  readonly username: string | null;
  readonly port: number | null;
  readonly environment_id: string | null;
  readonly label: string;
  readonly machine: string | null;
  readonly bridge_enabled: number;
  readonly password_secret_name: string | null;
  readonly host_session_secret_name: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
}

interface SshBridgeTokenRow {
  readonly id: string;
  readonly ssh_environment_id: string;
  readonly token_hash: string;
  readonly label: string;
  readonly route_class: string;
  readonly created_at: string;
  readonly last_used_at: string | null;
  readonly revoked_at: string | null;
  readonly target_label?: string;
}

export interface SshBridgePeerTokenCreated {
  readonly token: SshBridgePeerTokenSummary;
  readonly secret: string;
}

interface ActiveTunnelState {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  localPort: number;
  remotePort: number;
  remoteServerKind: "external" | "managed" | null;
  activeConnections: number;
  lastActivityMs: number;
}

type BridgeInvalidationEvent =
  | { readonly type: "bridge_disabled"; readonly bridgeId: string }
  | { readonly type: "token_revoked"; readonly bridgeId: string; readonly tokenId: string };

export interface ResolvedBridgeUpstream {
  readonly id: SshBridgeId;
  readonly environmentId: EnvironmentId | null;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

export interface VerifiedBridgePeerToken {
  readonly tokenId: SshBridgePeerTokenId;
  readonly bridgeId: SshBridgeId;
  readonly label: string;
  readonly routeClass: "peer-link";
}

export class ServerSshEnvironmentManager extends Context.Service<
  ServerSshEnvironmentManager,
  {
    readonly list: Effect.Effect<ReadonlyArray<SshEnvironmentSummary>, SshEnvironmentError>;
    readonly listShared: Effect.Effect<
      ReadonlyArray<SharedSshEnvironmentSummary>,
      SshEnvironmentError
    >;
    readonly get: (
      id: SshBridgeId,
    ) => Effect.Effect<Option.Option<SshEnvironmentSummary>, SshEnvironmentError>;
    readonly discoverHosts: Effect.Effect<
      ReadonlyArray<DesktopDiscoveredSshHost>,
      SshEnvironmentError
    >;
    readonly add: (
      input: SshEnvironmentAddInput,
    ) => Effect.Effect<SshEnvironmentSummary, SshEnvironmentError>;
    readonly remove: (id: SshBridgeId) => Effect.Effect<boolean, SshEnvironmentError>;
    readonly setBridgeEnabled: (
      id: SshBridgeId,
      bridgeEnabled: boolean,
    ) => Effect.Effect<SshEnvironmentSummary, SshEnvironmentError>;
    readonly connect: (
      input: SshEnvironmentConnectInput,
    ) => Effect.Effect<SshEnvironmentSummary, SshEnvironmentError>;
    readonly disconnect: (id: SshBridgeId) => Effect.Effect<void, SshEnvironmentError>;
    readonly ensureBridgeUpstream: (
      bridgeId: SshBridgeId,
      options?: { readonly requireBridgeEnabled?: boolean },
    ) => Effect.Effect<ResolvedBridgeUpstream, SshEnvironmentError>;
    readonly isBridgeEnabled: (bridgeId: SshBridgeId) => Effect.Effect<boolean>;
    readonly invalidateTunnel: (bridgeId: SshBridgeId) => Effect.Effect<void>;
    readonly trackActiveConnection: (
      bridgeId: SshBridgeId,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly issueBridgeTicket: (input: {
      readonly bridgeId: SshBridgeId;
      readonly sessionId: AuthSessionId;
    }) => Effect.Effect<SshBridgeTicketResult, SshEnvironmentError>;
    readonly mintBridgeClientPairing: (input: {
      readonly bridgeId: SshBridgeId;
      readonly callerScopes: ReadonlyArray<AuthEnvironmentScope>;
      readonly clientLabel: string;
    }) => Effect.Effect<SshBridgeClientPairingResult, SshEnvironmentError>;
    readonly mintBridgePeerPairing: (input: {
      readonly bridgeId: SshBridgeId;
      readonly access: AuthMcpClientAccess;
      readonly label?: string | undefined;
      readonly includeBridgeToken?: boolean | undefined;
    }) => Effect.Effect<SshBridgePeerPairingResult, SshEnvironmentError>;
    readonly listBridgePeerTokens: Effect.Effect<
      ReadonlyArray<SshBridgePeerTokenSummary>,
      SshEnvironmentError
    >;
    readonly createBridgePeerToken: (input: {
      readonly bridgeId: SshBridgeId;
      readonly label: string;
    }) => Effect.Effect<SshBridgePeerTokenCreated, SshEnvironmentError>;
    readonly revokeBridgePeerToken: (
      tokenId: SshBridgePeerTokenId,
    ) => Effect.Effect<boolean, SshEnvironmentError>;
    readonly verifyBridgePeerToken: (
      secret: string,
      bridgeId: SshBridgeId,
    ) => Effect.Effect<Option.Option<VerifiedBridgePeerToken>>;
    readonly awaitBridgeInvalidation: (
      bridgeId: SshBridgeId,
      peerTokenId?: SshBridgePeerTokenId,
    ) => Effect.Effect<void>;
  }
>()("t3/ssh/ServerSshEnvironmentManager") {}

const failStorage = (cause: unknown) =>
  Effect.logWarning("SSH environment storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new SshEnvironmentError({
          reason: "storage",
          message: "SSH environment configuration could not be read or saved.",
          cause,
        }),
      ),
    ),
  );

const normalizeTarget = (target: DesktopSshEnvironmentTarget): DesktopSshEnvironmentTarget => {
  const hostname = target.hostname.trim();
  const alias = target.alias.trim() || hostname;
  const username = target.username?.trim() || null;
  const port =
    target.port !== null && target.port > 0 && target.port <= 65_535 ? target.port : null;
  return { alias, hostname, username, port };
};

const rowTarget = (row: SshEnvironmentRow): DesktopSshEnvironmentTarget => ({
  alias: row.alias,
  hostname: row.hostname,
  username: row.username,
  port: row.port,
});

const parseMachine = (value: string | null): EnvironmentMachineKind | null =>
  value !== null && isEnvironmentMachineKind(value) ? value : null;

const disabledPasswordPrompt = SshAuth.SshPasswordPrompt.of({
  isAvailable: false,
  request: Effect.fn("SshAuth.SshPasswordPrompt.request")(function* () {
    return yield* new SshPasswordPromptError({
      message: "Interactive SSH prompts are unavailable on server-hosted SSH connections.",
    });
  }),
});

const readOrCreateLauncherId = Effect.fn("ssh.readOrCreateLauncherId")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const stored = yield* fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    if (/^[0-9a-f]{32}$/u.test(stored.trim())) return stored.trim();
    const launcherId = (yield* random.uuidV4()).replace(/-/g, "");
    yield* fs.writeFileString(filePath, `${launcherId}\n`);
    return launcherId;
  },
  Effect.orElseSucceed(() => null),
);

const hashToken = Effect.fn("ServerSshEnvironmentManager.hashToken")(function* (
  digest: Digest.Digest["Service"],
  secret: string,
) {
  return yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(secret))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
});

const isSshEnvironmentError = Schema.is(SshEnvironmentError);

const toSshConnectError = (cause: unknown): SshEnvironmentError => {
  if (isSshEnvironmentError(cause)) return cause;
  const raw = cause instanceof Error ? cause.message : String(cause);
  if (SshAuth.isSshAuthFailure(cause)) {
    return new SshEnvironmentError({
      reason: "auth_failed",
      message: "SSH authentication failed for this host.",
      cause,
    });
  }
  if (
    cause !== null &&
    typeof cause === "object" &&
    "_tag" in cause &&
    cause._tag === "SshInvalidTargetError"
  ) {
    return new SshEnvironmentError({
      reason: "invalid_target",
      message: raw || "Invalid SSH target.",
      cause,
    });
  }
  return new SshEnvironmentError({
    reason: "unreachable",
    message: raw || "Could not connect to the SSH host.",
    cause,
  });
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const tickets = yield* SshBridgeTickets.SshBridgeTickets;
  const tunnelManager = yield* SshTunnel.SshEnvironmentManager;
  const httpClient = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;

  const sshRuntimeContext = Context.empty().pipe(
    Context.add(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Context.add(Digest.Digest, digest),
    Context.add(SecureRandom.SecureRandom, random),
    Context.add(FileSystem.FileSystem, fs),
    Context.add(Path.Path, path),
    Context.add(HttpClient.HttpClient, httpClient),
    Context.add(NetService.NetService, net),
    Context.add(SshAuth.SshPasswordPrompt, disabledPasswordPrompt),
  );

  const serviceScope = yield* Effect.scope;
  const activeTunnels = new Map<string, ActiveTunnelState>();
  const inFlightWakeups = new Map<
    string,
    {
      readonly deferred: Deferred.Deferred<ResolvedBridgeUpstream, SshEnvironmentError>;
      readonly fiber: Fiber.Fiber<void, never>;
    }
  >();
  const tokenLastUsedWriteMs = new Map<string, number>();
  const ensureLock = yield* KeyedLock.make<string>();
  const invalidationPubSub = yield* PubSub.unbounded<BridgeInvalidationEvent>();
  const utf8Encoder = new TextEncoder();
  const utf8Decoder = new TextDecoder();

  const cancelInFlightWakeup = Effect.fn("ServerSshEnvironmentManager.cancelInFlightWakeup")(
    function* (id: string) {
      const pending = inFlightWakeups.get(id);
      if (pending === undefined) return;
      inFlightWakeups.delete(id);
      yield* Deferred.fail(
        pending.deferred,
        new SshEnvironmentError({
          reason: "bridge_disabled",
          message: "SSH tunnel startup was cancelled.",
        }),
      ).pipe(Effect.ignore);
      yield* Fiber.interrupt(pending.fiber);
    },
  );

  const readSecretString = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map(Option.map((bytes) => utf8Decoder.decode(bytes))),
        Effect.catch(failStorage),
      );

  const writeSecretString = (name: string, value: string) =>
    secrets.set(name, utf8Encoder.encode(value)).pipe(Effect.catch(failStorage));

  const deleteSecretBestEffort = (name: string | null) =>
    name === null ? Effect.void : secrets.remove(name).pipe(Effect.ignore);

  const readRowById = (id: string) =>
    sql<SshEnvironmentRow>`SELECT * FROM ssh_environments WHERE id = ${id}`.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  const readRowByTarget = (target: DesktopSshEnvironmentTarget) =>
    sql<SshEnvironmentRow>`
      SELECT * FROM ssh_environments
      WHERE hostname = ${target.hostname}
        AND COALESCE(username, '') = ${target.username ?? ""}
        AND COALESCE(port, 22) = ${target.port ?? 22}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  const readAllRows = sql<SshEnvironmentRow>`
    SELECT * FROM ssh_environments ORDER BY label, created_at, id
  `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));

  const statusForRow = (row: SshEnvironmentRow): SshEnvironmentStatus => {
    if (activeTunnels.has(row.id)) return "connected";
    return row.last_error !== null ? "unreachable" : "idle";
  };

  const toSummary = (row: SshEnvironmentRow): SshEnvironmentSummary => ({
    id: SshBridgeId.make(row.id),
    target: rowTarget(row),
    environmentId: row.environment_id === null ? null : EnvironmentId.make(row.environment_id),
    label: row.label,
    machine: parseMachine(row.machine),
    bridgeEnabled: row.bridge_enabled === 1,
    hasSavedPassword: row.password_secret_name !== null,
    status: statusForRow(row),
    lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
    lastError: row.last_error,
    createdAt: DateTime.makeUnsafe(row.created_at),
    updatedAt: DateTime.makeUnsafe(row.updated_at),
  });

  const toSharedSummary = (row: SshEnvironmentRow): SharedSshEnvironmentSummary => ({
    bridgeId: SshBridgeId.make(row.id),
    environmentId: row.environment_id === null ? null : EnvironmentId.make(row.environment_id),
    label: row.label,
    machine: parseMachine(row.machine),
    status: statusForRow(row),
    lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
  });

  const passwordForRow = (row: SshEnvironmentRow, oneTimePassword?: string) =>
    Effect.fn("ServerSshEnvironmentManager.passwordForRow")(function* (
      _resolved: DesktopSshEnvironmentTarget,
    ) {
      if (oneTimePassword !== undefined && oneTimePassword.length > 0) {
        return { value: Redacted.make(oneTimePassword), source: "manual" as const };
      }
      if (row.password_secret_name !== null) {
        const stored = yield* secrets.get(row.password_secret_name).pipe(
          Effect.map(Option.map((bytes) => utf8Decoder.decode(bytes))),
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isSome(stored) && stored.value.length > 0) {
          return { value: Redacted.make(stored.value), source: "manual" as const };
        }
      }
      return undefined;
    });

  const remoteApiClient = (httpBaseUrl: string) =>
    HttpApiClient.make(RemoteHostHttpApi, { baseUrl: httpBaseUrl }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.transform(httpClient, (effect) =>
          effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
        ),
      ),
    );

  const probeDescriptor = (httpBaseUrl: string) =>
    remoteApiClient(httpBaseUrl).pipe(
      Effect.flatMap((client) => client.metadata.descriptor()),
      Effect.timeout(Duration.seconds(10)),
      Effect.mapError(
        (cause) =>
          new SshEnvironmentError({
            reason: "unreachable",
            message: "The remote SSH T3 Code server did not return a valid environment descriptor.",
            cause,
          }),
      ),
    );

  const ensureTunnelLocked = Effect.fn("ServerSshEnvironmentManager.ensureTunnelLocked")(function* (
    row: SshEnvironmentRow,
    options?: {
      readonly password?: string | undefined;
      readonly issuePairingToken?: boolean | undefined;
      readonly bypassUnreachableBackoff?: boolean | undefined;
      readonly targetVersion?: string | undefined;
    },
  ) {
    const liveRow = yield* readRowById(row.id);
    if (Option.isNone(liveRow)) {
      return yield* new SshEnvironmentError({
        reason: "not_found",
        message: "SSH environment was removed while connecting.",
      });
    }
    const current = liveRow.value;
    const target = rowTarget(current);
    const bootstrap = yield* tunnelManager
      .ensureEnvironment(target, {
        ...(options?.issuePairingToken === true ? { issuePairingToken: true } : {}),
        ...(options?.bypassUnreachableBackoff === true || options?.password !== undefined
          ? { bypassUnreachableBackoff: true }
          : {}),
        ...(options?.targetVersion === undefined ? {} : { targetVersion: options.targetVersion }),
        passwordForTarget: passwordForRow(current, options?.password),
      })
      .pipe(
        Effect.provide(sshRuntimeContext),
        Effect.mapError(toSshConnectError),
        Effect.tapError((error) =>
          DateTime.now.pipe(
            Effect.flatMap(
              (now) =>
                sql`
                  UPDATE ssh_environments
                  SET last_error = ${error.message}, updated_at = ${DateTime.formatIso(now)}
                  WHERE id = ${current.id}
                `,
            ),
            Effect.ignore,
          ),
        ),
      );

    const descriptor = yield* probeDescriptor(bootstrap.httpBaseUrl);
    if (current.environment_id !== null && descriptor.environmentId !== current.environment_id) {
      return yield* new SshEnvironmentError({
        reason: "environment_mismatch",
        message: `SSH target "${current.label}" answered as environment ${descriptor.label} (${descriptor.environmentId}) instead of the expected environment.`,
      });
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const machine = resolveEnvironmentMachineKind({ environment: descriptor });
    const nextLabel = descriptor.label || current.label;
    yield* sql`
      UPDATE ssh_environments
      SET environment_id = ${descriptor.environmentId},
          label = ${nextLabel},
          machine = ${machine},
          last_reached_at = ${nowIso},
          last_error = NULL,
          updated_at = ${nowIso}
      WHERE id = ${row.id}
    `.pipe(Effect.catch(failStorage));

    const nowMs = yield* Clock.currentTimeMillis;
    const prev = activeTunnels.get(row.id);
    const localPort = Number.parseInt(new URL(bootstrap.httpBaseUrl).port, 10) || 0;
    const remotePort = bootstrap.remotePort ?? 3773;
    if (
      prev !== undefined &&
      prev.httpBaseUrl === bootstrap.httpBaseUrl &&
      prev.wsBaseUrl === bootstrap.wsBaseUrl
    ) {
      prev.localPort = localPort;
      prev.remotePort = remotePort;
      prev.remoteServerKind = bootstrap.remoteServerKind ?? null;
      prev.lastActivityMs = nowMs;
    } else {
      activeTunnels.set(row.id, {
        httpBaseUrl: bootstrap.httpBaseUrl,
        wsBaseUrl: bootstrap.wsBaseUrl,
        localPort,
        remotePort,
        remoteServerKind: bootstrap.remoteServerKind ?? null,
        activeConnections: 0,
        lastActivityMs: nowMs,
      });
    }

    return {
      bootstrap,
      localPort,
      remotePort,
      descriptor,
      label: nextLabel,
      environmentId: descriptor.environmentId,
    };
  });

  /**
   * Maintains one persistent `access:write` bearer session for host A on B so A can mint
   * access-bound `peer-link` and scoped client pairings via B's standard HTTP APIs—even on
   * unmodified older B servers.
   */
  const callRemotePairingEndpoint = Effect.fn(
    "ServerSshEnvironmentManager.callRemotePairingEndpoint",
  )(function* (
    row: SshEnvironmentRow,
    payload:
      | {
          readonly label: string;
          readonly scopes: ReadonlyArray<AuthGrantScope>;
        }
      | {
          readonly label: string;
          readonly access: AuthMcpClientAccess;
          readonly purpose: "peer-link";
        },
  ) {
    const selfDescriptor = yield* environment.getDescriptor;
    const { bootstrap, environmentId, label } = yield* ensureLock.withLock(
      row.id,
      ensureTunnelLocked(row),
    );
    let currentHttpBaseUrl = bootstrap.httpBaseUrl;

    const bootstrapHostSession = Effect.fn("ServerSshEnvironmentManager.bootstrapHostSession")(
      function* () {
        const refreshed = yield* ensureLock.withLock(
          row.id,
          ensureTunnelLocked(row, { issuePairingToken: true }),
        );
        currentHttpBaseUrl = refreshed.bootstrap.httpBaseUrl;
        const pairingToken = refreshed.bootstrap.pairingToken;
        if (!pairingToken) {
          return yield* new SshEnvironmentError({
            reason: "pairing_failed",
            message: "Remote SSH host did not issue a bootstrap pairing token.",
          });
        }
        const refreshedClient = yield* remoteApiClient(currentHttpBaseUrl);
        const exchanged = yield* refreshedClient.auth
          .token({
            headers: {},
            payload: {
              grant_type: AuthTokenExchangeGrantType,
              subject_token: pairingToken,
              subject_token_type: AuthEnvironmentBootstrapTokenType,
              requested_token_type: AuthAccessTokenType,
              client_label: `${HOST_CLIENT_LABEL_PREFIX}${selfDescriptor.label}`,
              client_device_type: "desktop",
            },
          })
          .pipe(
            Effect.timeout(Duration.seconds(10)),
            Effect.mapError(
              (cause) =>
                new SshEnvironmentError({
                  reason: "pairing_failed",
                  message: "Could not establish host management session on the remote SSH server.",
                  cause,
                }),
            ),
          );
        const secretName = row.host_session_secret_name ?? `ssh-host-session-${row.id}`;
        yield* writeSecretString(secretName, exchanged.access_token);
        if (row.host_session_secret_name !== secretName) {
          yield* sql`
            UPDATE ssh_environments SET host_session_secret_name = ${secretName} WHERE id = ${row.id}
          `.pipe(Effect.catch(failStorage));
        }
        return {
          token: exchanged.access_token,
          scopes: new Set(exchanged.scope.split(/\s+/u).filter(Boolean)),
        };
      },
    );

    const existingToken =
      row.host_session_secret_name === null
        ? Option.none()
        : yield* readSecretString(row.host_session_secret_name);
    const initialSession =
      Option.isSome(existingToken) && existingToken.value.length > 0
        ? { token: existingToken.value, scopes: null as ReadonlySet<string> | null }
        : yield* bootstrapHostSession();

    // Shared helper inside `callRemotePairingEndpoint`; its span already covers both attempts.
    const narrowClientScopes = Effect.fnUntraced(function* (
      hostScopes: ReadonlySet<string> | null,
    ) {
      if ("purpose" in payload || hostScopes === null) return payload;
      const narrowed = payload.scopes.filter((scope) => hostScopes.has(scope));
      if (narrowed.length === 0) {
        return yield* new SshEnvironmentError({
          reason: "pairing_failed",
          message: "Remote SSH host session holds none of the requested client scopes.",
        });
      }
      return { label: payload.label, scopes: narrowed };
    });

    const invoke = (bearer: string, httpBaseUrl: string, hostScopes: ReadonlySet<string> | null) =>
      narrowClientScopes(hostScopes).pipe(
        Effect.flatMap((effectivePayload) =>
          remoteApiClient(httpBaseUrl).pipe(
            Effect.flatMap((apiClient) =>
              apiClient.auth
                .pairingCredential({
                  headers: { authorization: `Bearer ${bearer}` },
                  payload:
                    "purpose" in effectivePayload
                      ? {
                          label: effectivePayload.label,
                          access: effectivePayload.access,
                          purpose: "peer-link",
                        }
                      : { label: effectivePayload.label, scopes: effectivePayload.scopes },
                })
                .pipe(Effect.timeout(Duration.seconds(10))),
            ),
          ),
        ),
      );

    const issued = yield* invoke(
      initialSession.token,
      currentHttpBaseUrl,
      initialSession.scopes,
    ).pipe(
      Effect.catch((firstError) =>
        Effect.gen(function* () {
          if (isSshEnvironmentError(firstError)) return yield* firstError;
          // If B revoked, expired, or lacks newly added scopes on A's cached host session,
          // re-bootstrap once over SSH.
          const isAuthRejection =
            (firstError !== null &&
              typeof firstError === "object" &&
              "_tag" in firstError &&
              (firstError._tag === "EnvironmentAuthInvalidError" ||
                firstError._tag === "EnvironmentScopeRequiredError")) ||
            (HttpClientError.isHttpClientError(firstError) &&
              firstError.reason._tag === "StatusCodeError" &&
              firstError.reason.response.status === 401);
          if (!isAuthRejection) {
            return yield* new SshEnvironmentError({
              reason: "pairing_failed",
              message: "Remote SSH server refused to issue a pairing credential.",
              cause: firstError,
            });
          }
          const refreshed = yield* bootstrapHostSession();
          return yield* invoke(refreshed.token, currentHttpBaseUrl, refreshed.scopes).pipe(
            Effect.mapError((cause) =>
              isSshEnvironmentError(cause)
                ? cause
                : new SshEnvironmentError({
                    reason: "pairing_failed",
                    message: "Remote SSH server refused to issue a pairing credential.",
                    cause,
                  }),
            ),
          );
        }),
      ),
    );

    return {
      environmentId,
      label,
      credential: issued.credential,
      expiresAt: issued.expiresAt,
    };
  });

  // Periodically close idle SSH tunnels that have no active proxied WS/SSE sockets.
  yield* Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const staleIds: Array<string> = [];
    for (const [id, state] of activeTunnels) {
      if (state.activeConnections <= 0 && nowMs - state.lastActivityMs >= IDLE_TUNNEL_GRACE_MS) {
        staleIds.push(id);
      }
    }
    for (const id of staleIds) {
      const row = yield* readRowById(id).pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(row)) {
        activeTunnels.delete(id);
        continue;
      }
      yield* ensureLock
        .withLock(
          id,
          Effect.gen(function* () {
            const current = activeTunnels.get(id);
            const checkNowMs = yield* Clock.currentTimeMillis;
            if (
              current === undefined ||
              current.activeConnections > 0 ||
              checkNowMs - current.lastActivityMs < IDLE_TUNNEL_GRACE_MS
            ) {
              return;
            }
            activeTunnels.delete(id);
            yield* tunnelManager
              .disconnectEnvironment(rowTarget(row.value))
              .pipe(Effect.provide(sshRuntimeContext), Effect.ignore);
          }),
        )
        .pipe(Effect.ignore);
    }
  }).pipe(Effect.repeat(Schedule.spaced(IDLE_SWEEP_INTERVAL)), Effect.forkScoped);

  const list: ServerSshEnvironmentManager["Service"]["list"] = Effect.gen(function* () {
    const rows = yield* readAllRows;
    return rows.map(toSummary);
  }).pipe(Effect.withSpan("ServerSshEnvironmentManager.list"));

  const listShared: ServerSshEnvironmentManager["Service"]["listShared"] = Effect.gen(function* () {
    const rows = yield* sql<SshEnvironmentRow>`
        SELECT * FROM ssh_environments WHERE bridge_enabled = 1 ORDER BY label, created_at, id
      `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));
    return rows.map(toSharedSummary);
  }).pipe(Effect.withSpan("ServerSshEnvironmentManager.listShared"));

  const get: ServerSshEnvironmentManager["Service"]["get"] = Effect.fn(
    "ServerSshEnvironmentManager.get",
  )(function* (id) {
    const row = yield* readRowById(id);
    return Option.map(row, toSummary);
  });

  const discoverHosts: ServerSshEnvironmentManager["Service"]["discoverHosts"] = discoverSshHosts(
    {},
  ).pipe(
    Effect.provide(sshRuntimeContext),
    Effect.mapError(
      (cause) =>
        new SshEnvironmentError({
          reason: "storage",
          message: "Could not read SSH hosts from ~/.ssh/config.",
          cause,
        }),
    ),
    Effect.withSpan("ServerSshEnvironmentManager.discoverHosts"),
  );

  const add: ServerSshEnvironmentManager["Service"]["add"] = Effect.fn(
    "ServerSshEnvironmentManager.add",
  )(function* (input) {
    const target = normalizeTarget(input.target);
    if (target.hostname.length === 0) {
      return yield* new SshEnvironmentError({
        reason: "invalid_target",
        message: "SSH hostname or alias is required.",
      });
    }
    const existing = yield* readRowByTarget(target);
    if (Option.isSome(existing)) {
      return yield* new SshEnvironmentError({
        reason: "duplicate",
        message: `SSH host "${target.alias}" is already configured on this server.`,
      });
    }
    const id = SshBridgeId.make(Base64Url.encode(yield* random.randomBytes(12)));
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const label = input.label?.trim() || target.alias;
    const bridgeEnabled = input.bridgeEnabled === true ? 1 : 0;
    let passwordSecretName: string | null = null;
    if (input.savePassword === true && input.password && input.password.length > 0) {
      passwordSecretName = `ssh-env-password-${id}`;
      yield* writeSecretString(passwordSecretName, input.password);
    }
    yield* sql`
      INSERT INTO ssh_environments (
        id, alias, hostname, username, port, environment_id, label, machine,
        bridge_enabled, password_secret_name, host_session_secret_name,
        created_at, updated_at, last_reached_at, last_error
      ) VALUES (
        ${id}, ${target.alias}, ${target.hostname}, ${target.username}, ${target.port},
        NULL, ${label}, NULL, ${bridgeEnabled}, ${passwordSecretName}, NULL,
        ${nowIso}, ${nowIso}, NULL, NULL
      )
    `.pipe(
      Effect.onError(() => deleteSecretBestEffort(passwordSecretName)),
      Effect.catch(failStorage),
    );

    if (input.connectNow === true) {
      return yield* connect({
        id,
        ...(input.password === undefined ? {} : { password: input.password }),
      }).pipe(Effect.onError(() => remove(id).pipe(Effect.ignore)));
    }
    const created = yield* readRowById(id);
    return toSummary(Option.getOrThrow(created));
  });

  const setBridgeEnabled: ServerSshEnvironmentManager["Service"]["setBridgeEnabled"] = Effect.fn(
    "ServerSshEnvironmentManager.setBridgeEnabled",
  )(function* (id, bridgeEnabled) {
    const rowOpt = yield* readRowById(id);
    if (Option.isNone(rowOpt)) {
      return yield* new SshEnvironmentError({
        reason: "not_found",
        message: "SSH environment was not found.",
      });
    }
    const current = rowOpt.value;
    const nextBridgeEnabled = bridgeEnabled ? 1 : 0;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE ssh_environments
      SET bridge_enabled = ${nextBridgeEnabled}, updated_at = ${nowIso}
      WHERE id = ${current.id}
    `.pipe(Effect.catch(failStorage));

    if (current.bridge_enabled === 1 && nextBridgeEnabled === 0) {
      yield* PubSub.publish(invalidationPubSub, {
        type: "bridge_disabled",
        bridgeId: current.id,
      });
    }

    const updated = yield* readRowById(current.id);
    return toSummary(Option.getOrThrow(updated));
  });

  const remove: ServerSshEnvironmentManager["Service"]["remove"] = Effect.fn(
    "ServerSshEnvironmentManager.remove",
  )(function* (id) {
    yield* cancelInFlightWakeup(id);
    return yield* ensureLock.withLock(
      id,
      Effect.gen(function* () {
        const rowOpt = yield* readRowById(id);
        if (Option.isNone(rowOpt)) return false;
        const row = rowOpt.value;
        // Delete the row before publishing invalidation and disconnecting SSH so incoming
        // requests immediately fail closed at `isBridgeEnabled` instead of racing disconnect.
        yield* sql`DELETE FROM ssh_environments WHERE id = ${id}`.pipe(Effect.catch(failStorage));
        yield* PubSub.publish(invalidationPubSub, { type: "bridge_disabled", bridgeId: id });
        activeTunnels.delete(id);
        yield* tunnelManager
          .disconnectEnvironment(rowTarget(row))
          .pipe(Effect.provide(sshRuntimeContext), Effect.ignore);
        yield* deleteSecretBestEffort(row.password_secret_name);
        yield* deleteSecretBestEffort(row.host_session_secret_name);
        return true;
      }),
    );
  });

  const connect: ServerSshEnvironmentManager["Service"]["connect"] = Effect.fn(
    "ServerSshEnvironmentManager.connect",
  )(function* (input) {
    const rowOpt = yield* readRowById(input.id);
    if (Option.isNone(rowOpt)) {
      return yield* new SshEnvironmentError({
        reason: "not_found",
        message: "SSH environment was not found.",
      });
    }
    yield* ensureLock.withLock(
      input.id,
      ensureTunnelLocked(rowOpt.value, {
        password: input.password,
        bypassUnreachableBackoff: input.bypassUnreachableBackoff,
        targetVersion: input.targetVersion,
      }),
    );
    const refreshed = yield* readRowById(input.id);
    return toSummary(Option.getOrThrow(refreshed));
  });

  const disconnect: ServerSshEnvironmentManager["Service"]["disconnect"] = Effect.fn(
    "ServerSshEnvironmentManager.disconnect",
  )(function* (id) {
    yield* cancelInFlightWakeup(id);
    yield* ensureLock.withLock(
      id,
      Effect.gen(function* () {
        const rowOpt = yield* readRowById(id);
        activeTunnels.delete(id);
        if (Option.isNone(rowOpt)) return;
        yield* tunnelManager
          .disconnectEnvironment(rowTarget(rowOpt.value))
          .pipe(Effect.provide(sshRuntimeContext), Effect.mapError(toSshConnectError));
      }),
    );
  });

  const ensureBridgeUpstream: ServerSshEnvironmentManager["Service"]["ensureBridgeUpstream"] =
    Effect.fn("ServerSshEnvironmentManager.ensureBridgeUpstream")(function* (bridgeId, options) {
      const rowOpt = yield* readRowById(bridgeId);
      if (Option.isNone(rowOpt)) {
        return yield* new SshEnvironmentError({
          reason: "not_found",
          message: "SSH bridge target not found.",
        });
      }
      const row = rowOpt.value;
      if (options?.requireBridgeEnabled !== false && row.bridge_enabled !== 1) {
        return yield* new SshEnvironmentError({
          reason: "bridge_disabled",
          message: "Bridge forwarding is disabled for this SSH host.",
        });
      }
      const cached = activeTunnels.get(bridgeId);
      if (cached !== undefined) {
        cached.lastActivityMs = yield* Clock.currentTimeMillis;
        return {
          id: SshBridgeId.make(row.id),
          environmentId:
            row.environment_id === null ? null : EnvironmentId.make(row.environment_id),
          label: row.label,
          httpBaseUrl: cached.httpBaseUrl,
          wsBaseUrl: cached.wsBaseUrl,
        };
      }
      const awaitUpstream = Effect.fn("ServerSshEnvironmentManager.awaitUpstream")(function* (
        deferred: Deferred.Deferred<ResolvedBridgeUpstream, SshEnvironmentError>,
      ) {
        const resolved = yield* Deferred.await(deferred);
        if (options?.requireBridgeEnabled !== false) {
          const enabled = yield* isBridgeEnabled(bridgeId);
          if (!enabled) {
            return yield* new SshEnvironmentError({
              reason: "bridge_disabled",
              message: "Bridge forwarding is disabled for this SSH host.",
            });
          }
        }
        return resolved;
      });
      const existing = inFlightWakeups.get(bridgeId);
      if (existing !== undefined) {
        return yield* awaitUpstream(existing.deferred);
      }
      // Run cold tunnel wakeup in `serviceScope` so a timed-out HTTP probe stops waiting
      // without interrupting the SSH connect/bootstrap in flight.
      const deferred = yield* Deferred.make<ResolvedBridgeUpstream, SshEnvironmentError>();
      const wakeup = ensureLock
        .withLock(
          bridgeId,
          Effect.gen(function* () {
            const warm = activeTunnels.get(bridgeId);
            if (warm !== undefined) {
              warm.lastActivityMs = yield* Clock.currentTimeMillis;
              return {
                id: SshBridgeId.make(row.id),
                environmentId:
                  row.environment_id === null ? null : EnvironmentId.make(row.environment_id),
                label: row.label,
                httpBaseUrl: warm.httpBaseUrl,
                wsBaseUrl: warm.wsBaseUrl,
              } satisfies ResolvedBridgeUpstream;
            }
            const { bootstrap, environmentId, label } = yield* ensureTunnelLocked(row);
            return {
              id: SshBridgeId.make(row.id),
              environmentId,
              label,
              httpBaseUrl: bootstrap.httpBaseUrl,
              wsBaseUrl: bootstrap.wsBaseUrl,
            } satisfies ResolvedBridgeUpstream;
          }),
        )
        .pipe(
          Effect.exit,
          Effect.flatMap((exit) => Deferred.done(deferred, exit)),
          Effect.ensuring(
            Effect.sync(() => {
              if (inFlightWakeups.get(bridgeId)?.deferred === deferred) {
                inFlightWakeups.delete(bridgeId);
              }
            }),
          ),
          Effect.asVoid,
        );
      const fiber = yield* Effect.forkIn(wakeup, serviceScope);
      inFlightWakeups.set(bridgeId, { deferred, fiber });
      return yield* awaitUpstream(deferred);
    });

  const isBridgeEnabled: ServerSshEnvironmentManager["Service"]["isBridgeEnabled"] = Effect.fn(
    "ServerSshEnvironmentManager.isBridgeEnabled",
  )(function* (bridgeId) {
    const row = yield* readRowById(bridgeId).pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(row) && row.value.bridge_enabled === 1;
  });

  const invalidateTunnel: ServerSshEnvironmentManager["Service"]["invalidateTunnel"] = (bridgeId) =>
    Effect.sync(() => {
      activeTunnels.delete(bridgeId);
    });

  const trackActiveConnection: ServerSshEnvironmentManager["Service"]["trackActiveConnection"] = (
    bridgeId,
  ) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const state = activeTunnels.get(bridgeId);
        if (state !== undefined) {
          state.activeConnections += 1;
          state.lastActivityMs = yield* Clock.currentTimeMillis;
        }
        return state;
      }),
      (state) =>
        Effect.gen(function* () {
          if (state !== undefined) {
            state.activeConnections = Math.max(0, state.activeConnections - 1);
            state.lastActivityMs = yield* Clock.currentTimeMillis;
          }
        }),
    ).pipe(Effect.asVoid);

  const issueBridgeTicket: ServerSshEnvironmentManager["Service"]["issueBridgeTicket"] = Effect.fn(
    "ServerSshEnvironmentManager.issueBridgeTicket",
  )(function* (input) {
    const rowOpt = yield* readRowById(input.bridgeId);
    if (Option.isNone(rowOpt)) {
      return yield* new SshEnvironmentError({
        reason: "not_found",
        message: "SSH bridge target not found.",
      });
    }
    if (rowOpt.value.bridge_enabled !== 1) {
      return yield* new SshEnvironmentError({
        reason: "bridge_disabled",
        message: "Bridge forwarding is disabled for this SSH host.",
      });
    }
    const issued = yield* tickets.issue({
      sessionId: input.sessionId,
      bridgeId: input.bridgeId,
    });
    return {
      bridgeId: input.bridgeId,
      environmentId:
        rowOpt.value.environment_id === null
          ? null
          : EnvironmentId.make(rowOpt.value.environment_id),
      ...issued,
    };
  });

  const mintBridgeClientPairing: ServerSshEnvironmentManager["Service"]["mintBridgeClientPairing"] =
    Effect.fn("ServerSshEnvironmentManager.mintBridgeClientPairing")(function* (input) {
      const rowOpt = yield* readRowById(input.bridgeId);
      if (Option.isNone(rowOpt)) {
        return yield* new SshEnvironmentError({
          reason: "not_found",
          message: "SSH bridge target not found.",
        });
      }
      if (rowOpt.value.bridge_enabled !== 1) {
        return yield* new SshEnvironmentError({
          reason: "bridge_disabled",
          message: "Bridge forwarding is disabled for this SSH host.",
        });
      }
      const grantedScopes = AuthStandardClientScopes.filter((scope) =>
        input.callerScopes.includes(scope),
      );
      if (grantedScopes.length === 0) {
        return yield* new SshEnvironmentError({
          reason: "pairing_failed",
          message: "The caller holds no client scopes that can be delegated to the SSH host.",
        });
      }
      const selfDescriptor = yield* environment.getDescriptor;
      const clientLabel = Array.from(input.clientLabel.trim() || "T3 Code client")
        .slice(0, 80)
        .join("");
      const paired = yield* callRemotePairingEndpoint(rowOpt.value, {
        label: `${clientLabel} · via ${selfDescriptor.label}`,
        scopes: grantedScopes,
      });
      return {
        bridgeId: input.bridgeId,
        environmentId: paired.environmentId,
        label: paired.label,
        credential: paired.credential,
        expiresAt: paired.expiresAt,
      };
    });

  const createBridgePeerToken: ServerSshEnvironmentManager["Service"]["createBridgePeerToken"] =
    Effect.fn("ServerSshEnvironmentManager.createBridgePeerToken")(function* (input) {
      const rowOpt = yield* readRowById(input.bridgeId);
      if (Option.isNone(rowOpt)) {
        return yield* new SshEnvironmentError({
          reason: "not_found",
          message: "SSH bridge target not found.",
        });
      }
      if (rowOpt.value.bridge_enabled !== 1) {
        return yield* new SshEnvironmentError({
          reason: "bridge_disabled",
          message: "Enable bridge forwarding on this SSH host before creating a peer token.",
        });
      }
      const id = SshBridgePeerTokenId.make(Base64Url.encode(yield* random.randomBytes(12)));
      const secret = `t3br_${Base64Url.encode(yield* random.randomBytes(32))}`;
      const tokenHash = yield* hashToken(digest, secret);
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      yield* sql`
        INSERT INTO ssh_bridge_tokens (
          id, ssh_environment_id, token_hash, label, route_class, created_at, last_used_at, revoked_at
        ) VALUES (
          ${id}, ${input.bridgeId}, ${tokenHash}, ${input.label.trim()}, 'peer-link', ${nowIso}, NULL, NULL
        )
      `.pipe(Effect.catch(failStorage));
      return {
        token: {
          id,
          bridgeId: input.bridgeId,
          targetLabel: rowOpt.value.label,
          label: input.label.trim(),
          createdAt: now,
          lastUsedAt: null,
        },
        secret,
      };
    });

  const mintBridgePeerPairing: ServerSshEnvironmentManager["Service"]["mintBridgePeerPairing"] =
    Effect.fn("ServerSshEnvironmentManager.mintBridgePeerPairing")(function* (input) {
      const includeBridgeToken = input.includeBridgeToken !== false;
      const rowOpt = yield* readRowById(input.bridgeId);
      if (Option.isNone(rowOpt)) {
        return yield* new SshEnvironmentError({
          reason: "not_found",
          message: "SSH bridge target not found.",
        });
      }
      if (includeBridgeToken && rowOpt.value.bridge_enabled !== 1) {
        return yield* new SshEnvironmentError({
          reason: "bridge_disabled",
          message: "Enable bridge forwarding on this SSH host before linking through it.",
        });
      }
      const selfDescriptor = yield* environment.getDescriptor;
      const peerLabel = input.label?.trim() || "Peer link";
      const paired = yield* callRemotePairingEndpoint(rowOpt.value, {
        label: includeBridgeToken
          ? `${peerLabel} · via ${selfDescriptor.label}`
          : selfDescriptor.label,
        access: input.access,
        purpose: "peer-link",
      });
      const createdToken = includeBridgeToken
        ? yield* createBridgePeerToken({
            bridgeId: input.bridgeId,
            label: peerLabel,
          })
        : null;
      return {
        bridgeId: input.bridgeId,
        environmentId: paired.environmentId,
        label: paired.label,
        credential: paired.credential,
        expiresAt: paired.expiresAt,
        bridgeTokenId: createdToken?.token.id ?? null,
        bridgeToken: createdToken?.secret ?? null,
      };
    });

  const listBridgePeerTokens: ServerSshEnvironmentManager["Service"]["listBridgePeerTokens"] =
    Effect.gen(function* () {
      const rows = yield* sql<SshBridgeTokenRow>`
        SELECT t.*, e.label AS target_label
        FROM ssh_bridge_tokens t
        JOIN ssh_environments e ON e.id = t.ssh_environment_id
        WHERE t.revoked_at IS NULL
        ORDER BY t.created_at DESC
      `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));
      return rows.map((row) => ({
        id: SshBridgePeerTokenId.make(row.id),
        bridgeId: SshBridgeId.make(row.ssh_environment_id),
        targetLabel: row.target_label ?? row.ssh_environment_id,
        label: row.label,
        createdAt: DateTime.makeUnsafe(row.created_at),
        lastUsedAt: row.last_used_at === null ? null : DateTime.makeUnsafe(row.last_used_at),
      }));
    }).pipe(Effect.withSpan("ServerSshEnvironmentManager.listBridgePeerTokens"));

  const revokeBridgePeerToken: ServerSshEnvironmentManager["Service"]["revokeBridgePeerToken"] =
    Effect.fn("ServerSshEnvironmentManager.revokeBridgePeerToken")(function* (tokenId) {
      const rows = yield* sql<{ readonly id: string; readonly ssh_environment_id: string }>`
        SELECT id, ssh_environment_id FROM ssh_bridge_tokens
        WHERE id = ${tokenId} AND revoked_at IS NULL
      `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));
      const found = rows[0];
      if (found === undefined) return false;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE ssh_bridge_tokens SET revoked_at = ${nowIso} WHERE id = ${tokenId}
      `.pipe(Effect.catch(failStorage));
      tokenLastUsedWriteMs.delete(tokenId);
      yield* PubSub.publish(invalidationPubSub, {
        type: "token_revoked",
        bridgeId: found.ssh_environment_id,
        tokenId,
      });
      return true;
    });

  const verifyBridgePeerToken: ServerSshEnvironmentManager["Service"]["verifyBridgePeerToken"] =
    Effect.fn("ServerSshEnvironmentManager.verifyBridgePeerToken")(function* (secret, bridgeId) {
      if (!secret.startsWith("t3br_")) return Option.none();
      const tokenHash = yield* hashToken(digest, secret);
      const rows = yield* sql<SshBridgeTokenRow>`
        SELECT t.* FROM ssh_bridge_tokens t
        JOIN ssh_environments e ON e.id = t.ssh_environment_id
        WHERE t.token_hash = ${tokenHash}
          AND t.ssh_environment_id = ${bridgeId}
          AND t.revoked_at IS NULL
          AND e.bridge_enabled = 1
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const found = rows[0];
      if (found === undefined) return Option.none();
      const nowMs = yield* Clock.currentTimeMillis;
      const prevWrite = tokenLastUsedWriteMs.get(found.id) ?? 0;
      if (nowMs - prevWrite >= PEER_TOKEN_LAST_USED_MIN_INTERVAL_MS) {
        tokenLastUsedWriteMs.set(found.id, nowMs);
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
        yield* sql`UPDATE ssh_bridge_tokens SET last_used_at = ${nowIso} WHERE id = ${found.id}`.pipe(
          Effect.ignore,
        );
      }
      return Option.some({
        tokenId: SshBridgePeerTokenId.make(found.id),
        bridgeId: SshBridgeId.make(found.ssh_environment_id),
        label: found.label,
        routeClass: "peer-link" as const,
      });
    });

  const awaitBridgeInvalidation: ServerSshEnvironmentManager["Service"]["awaitBridgeInvalidation"] =
    Effect.fn("ServerSshEnvironmentManager.awaitBridgeInvalidation")(
      function* (bridgeId, peerTokenId) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            // Subscribe before reading DB so a concurrent toggle/revocation cannot slip past.
            const subscription = yield* PubSub.subscribe(invalidationPubSub);
            const enabled = yield* isBridgeEnabled(bridgeId);
            if (!enabled) return;
            if (peerTokenId !== undefined) {
              const rows = yield* sql<{ readonly revoked_at: string | null }>`
              SELECT revoked_at FROM ssh_bridge_tokens WHERE id = ${peerTokenId}
            `.pipe(
                NodeSqliteClient.readOnly,
                Effect.orElseSucceed(() => []),
              );
              if (rows[0] === undefined || rows[0].revoked_at !== null) return;
            }
            while (true) {
              const event = yield* PubSub.take(subscription);
              if (event.bridgeId !== bridgeId) continue;
              if (event.type === "bridge_disabled") return;
              if (peerTokenId !== undefined && event.tokenId === peerTokenId) return;
            }
          }),
        );
      },
    );

  return ServerSshEnvironmentManager.of({
    list,
    listShared,
    get,
    discoverHosts,
    add,
    remove,
    setBridgeEnabled,
    connect,
    disconnect,
    ensureBridgeUpstream,
    isBridgeEnabled,
    invalidateTunnel,
    trackActiveConnection,
    issueBridgeTicket,
    mintBridgeClientPairing,
    mintBridgePeerPairing,
    listBridgePeerTokens,
    createBridgePeerToken,
    revokeBridgePeerToken,
    verifyBridgePeerToken,
    awaitBridgeInvalidation,
  });
});

const defaultTunnelManagerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const env = yield* HostProcess.Environment;
    const fs = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const launcherId = yield* Effect.cached(
      readOrCreateLauncherId(path.join(config.stateDir, "ssh-launcher-id")).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(SecureRandom.SecureRandom, random),
      ),
    );
    const devRemoteEntryPath = env.T3CODE_DEV_REMOTE_SERVER_ENTRY?.trim() || undefined;
    const releaseBaseUrl = env[CLI_RELEASE_BASE_URL_ENV]?.trim() || undefined;
    const cliRunner: SshTunnel.RemoteT3RunnerOptions =
      devRemoteEntryPath !== undefined
        ? {
            nodeScriptPath: devRemoteEntryPath,
            nodeEngineRange: packageJson.engines.node,
          }
        : {
            archiveVersion: packageJson.version,
            relayCacheDirectory: path.join(config.stateDir, "ssh-downloads"),
            ...(releaseBaseUrl === undefined ? {} : { releaseBaseUrl }),
          };
    return SshTunnel.SshEnvironmentManager.layer({
      resolveCliRunner: Effect.succeed(cliRunner),
      resolveLauncherId: launcherId,
    });
  }),
);

export const layer = Layer.effect(ServerSshEnvironmentManager, make).pipe(
  Layer.provideMerge(SshBridgeTickets.layer),
  Layer.provide(defaultTunnelManagerLayer),
);

/** Test/custom layer that accepts an already-provided `SshTunnel.SshEnvironmentManager`. */
export const layerWithTunnelManager = Layer.effect(ServerSshEnvironmentManager, make).pipe(
  Layer.provideMerge(SshBridgeTickets.layer),
);
