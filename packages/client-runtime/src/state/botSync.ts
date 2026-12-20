import {
  BOT_SYNC_CANDIDATES_ROUTE,
  BOT_SYNC_FAILOVER_ROUTE,
  BOT_SYNC_PAIR_ROUTE,
  BOT_SYNC_PEER_WORK_ROUTE,
  BOT_SYNC_STATUS_ROUTE,
  BOT_SYNC_SYNC_NOW_ROUTE,
  BOT_SYNC_UNPAIR_ROUTE,
  BotSyncCandidatesResult,
  BotSyncFailoverInput,
  BotSyncPairInput,
  BotSyncPeerWorkResponse,
  BotSyncStatus,
  type BotPeerWorkSnapshot,
  type BotSyncCandidate,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpMethod } from "effect/http";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection, PreparedHttpAuthorization } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { createRuntimeCommand, followStreamInEnvironment } from "./runtime.ts";

const BOT_SYNC_POLL_INTERVAL = "15 seconds";
const BOT_SYNC_PEER_WORK_POLL_INTERVAL = "30 seconds";
const BOT_SYNC_REQUEST_TIMEOUT = "15 seconds";

const decodeStatus = Schema.decodeUnknownEffect(BotSyncStatus);
const decodePeerWork = Schema.decodeUnknownEffect(BotSyncPeerWorkResponse);
const decodeCandidates = Schema.decodeUnknownEffect(BotSyncCandidatesResult);
const EMPTY_PEER_WORK: ReadonlyArray<BotPeerWorkSnapshot> = [];
const encodePairInput = Schema.encodeEffect(Schema.fromJsonString(BotSyncPairInput));
const encodeFailoverInput = Schema.encodeEffect(Schema.fromJsonString(BotSyncFailoverInput));
const decodeErrorPayload = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));

class BotSyncClientError extends Schema.TaggedError<BotSyncClientError>()("BotSyncClientError", {
  message: Schema.String,
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

export type BotSyncBadgeKind =
  | "off"
  | "failover-off"
  | "fencing"
  | "peer-offline"
  | "error"
  | "stale"
  | "failover-active"
  | "healthy-primary"
  | "healthy-standby";

export type BotSyncBadgeTone = "success" | "info" | "warning" | "error";

export interface BotSyncPresentation {
  readonly kind: BotSyncBadgeKind;
  readonly tone: BotSyncBadgeTone;
  readonly prominent: boolean;
}

/** Classifies a server's BotSyncStatus into a single visual severity so disabled or stale sync stands out. */
export function deriveBotSyncPresentation(
  status: BotSyncStatus | null,
): BotSyncPresentation | null {
  if (status === null) return null;
  if (!status.enabled) {
    return { kind: "off", tone: "warning", prominent: true };
  }
  if (status.role === null || !status.autoFailover) {
    return { kind: "failover-off", tone: "warning", prominent: true };
  }
  if (status.fencing) {
    return { kind: "fencing", tone: "warning", prominent: true };
  }
  if (status.peerConnection === "unreachable") {
    return { kind: "peer-offline", tone: "error", prominent: true };
  }
  if (status.lastSyncError !== null) {
    return { kind: "error", tone: "error", prominent: true };
  }
  if (status.stale) {
    return { kind: "stale", tone: "warning", prominent: true };
  }
  if (
    status.role === "primary" &&
    status.preferredPrimaryId !== null &&
    status.preferredPrimaryId !== status.environmentId
  ) {
    return { kind: "failover-active", tone: "warning", prominent: true };
  }
  if (status.role === "primary") {
    return { kind: "healthy-primary", tone: "success", prominent: false };
  }
  return { kind: "healthy-standby", tone: "info", prominent: false };
}

/** Seconds elapsed since an ISO timestamp, clamped at 0, or null if absent/invalid. */
export function botSyncAgeSeconds(iso: string | null, nowMs: number): number | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.floor((nowMs - parsed) / 1_000));
}

export const BOT_SYNC_INELIGIBLE_UNSUPPORTED_VERSION =
  "Peer needs a newer T3 Code version for automatic failover";
export const BOT_SYNC_INELIGIBLE_NO_BOT = "Bot is not set up on this machine";
export const BOT_SYNC_INELIGIBLE_PAIRED_ELSEWHERE = "Already paired with another machine";

export interface ResolvedBotSyncCandidates {
  readonly eligible: ReadonlyArray<BotSyncCandidate>;
  readonly ineligible: ReadonlyArray<BotSyncCandidate>;
  readonly defaultPeerId: EnvironmentId | null;
}

/** Filters ineligible candidates using client-known bot availability and prioritizes the already-syncing peer. */
export function resolveBotSyncCandidates(input: {
  readonly candidates: ReadonlyArray<BotSyncCandidate>;
  readonly currentPeerId: EnvironmentId | null;
  readonly hasBotOf?: (environmentId: EnvironmentId) => boolean | null;
}): ResolvedBotSyncCandidates {
  const refined = input.candidates.map((candidate): BotSyncCandidate => {
    if (!candidate.eligible) return candidate;
    if (input.hasBotOf?.(candidate.environmentId) === false) {
      return {
        ...candidate,
        eligible: false,
        ineligibleReason: BOT_SYNC_INELIGIBLE_NO_BOT,
      };
    }
    return candidate;
  });

  const compareCurrentFirst = (left: BotSyncCandidate, right: BotSyncCandidate) => {
    const leftCurrent = left.environmentId === input.currentPeerId ? 0 : 1;
    const rightCurrent = right.environmentId === input.currentPeerId ? 0 : 1;
    return leftCurrent - rightCurrent;
  };

  const eligible = refined.filter((candidate) => candidate.eligible).sort(compareCurrentFirst);
  const ineligible = refined.filter((candidate) => !candidate.eligible).sort(compareCurrentFirst);

  const defaultPeerId =
    input.currentPeerId !== null &&
    eligible.some((candidate) => candidate.environmentId === input.currentPeerId)
      ? input.currentPeerId
      : (eligible[0]?.environmentId ?? null);

  return { eligible, ineligible, defaultPeerId };
}

const buildAuthHeaders = Effect.fn("botSync.buildAuthHeaders")(function* (
  authorization: PreparedHttpAuthorization | null,
  method: HttpMethod.HttpMethod,
  url: string,
  signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>,
) {
  if (authorization === null) {
    return {} as Record<string, string>;
  }
  if (authorization._tag === "Bearer") {
    return { authorization: `Bearer ${authorization.token}` } as Record<string, string>;
  }
  if (Option.isNone(signer)) {
    return yield* new BotSyncClientError({
      message: "No DPoP signer is available for this environment.",
    });
  }
  const proof = yield* signer.value
    .createProof({ method, url, accessToken: authorization.accessToken })
    .pipe(
      Effect.mapError(
        (cause) =>
          new BotSyncClientError({
            message: "Could not sign the environment request.",
            cause,
          }),
      ),
    );
  return {
    authorization: `DPoP ${authorization.accessToken}`,
    dpop: proof,
  } as Record<string, string>;
});

const executeBotSyncJson = Effect.fn("botSync.executeJson")(function* <A, E>(input: {
  readonly prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly bodyJson?: string;
  readonly decode: (raw: unknown) => Effect.Effect<A, E>;
}) {
  const httpClient = yield* HttpClient.HttpClient;
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuth = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  let httpBaseUrl = input.prepared.httpBaseUrl;
  let rejectedAccessToken: string | undefined;

  for (;;) {
    let authorization = input.prepared.httpAuthorization;
    if (authorization?._tag === "Dpop") {
      if (Option.isNone(remoteAuth)) {
        return yield* new BotSyncClientError({
          message: "No relay authorization service is available.",
        });
      }
      const direct = authorization.directConnection;
      if (direct !== undefined) {
        authorization = yield* remoteAuth.value
          .authorizeDirectDpopHttp(direct, rejectedAccessToken)
          .pipe(
            Effect.mapError(
              (cause) =>
                new BotSyncClientError({
                  message: "Could not authorize environment request.",
                  cause,
                }),
            ),
          );
      } else {
        const current = yield* remoteAuth.value
          .authorizeDpopHttp({
            expectedEnvironmentId: input.prepared.environmentId,
            ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new BotSyncClientError({
                  message: "Could not authorize environment request.",
                  cause,
                }),
            ),
          );
        if (input.prepared.target._tag === "RelayConnectionTarget") {
          httpBaseUrl = current.httpBaseUrl;
        }
        authorization = current.httpAuthorization;
      }
    }

    const requestUrl = new URL(input.path, httpBaseUrl).toString();
    const headers = yield* buildAuthHeaders(authorization, input.method, requestUrl, signer);
    let request = (
      input.method === "GET"
        ? HttpClientRequest.get(requestUrl)
        : HttpClientRequest.post(requestUrl)
    ).pipe(HttpClientRequest.setHeaders(headers));
    if (input.bodyJson !== undefined) {
      request = request.pipe(HttpClientRequest.bodyText(input.bodyJson, "application/json"));
    }

    const execute = HttpClient.withScope(httpClient).execute(request);
    const response = yield* (
      authorization === null
        ? execute.pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { credentials: "include" }),
          )
        : execute
    ).pipe(
      Effect.timeout(BOT_SYNC_REQUEST_TIMEOUT),
      Effect.mapError(
        (cause) => new BotSyncClientError({ message: "Could not reach the environment.", cause }),
      ),
    );

    if (
      response.status === 401 &&
      authorization?._tag === "Dpop" &&
      rejectedAccessToken === undefined
    ) {
      rejectedAccessToken = authorization.accessToken;
      continue;
    }

    const jsonBody = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
    if (response.status < 200 || response.status >= 300) {
      const parsedError = decodeErrorPayload(jsonBody);
      return yield* new BotSyncClientError({
        status: response.status,
        message: Option.isSome(parsedError)
          ? parsedError.value.error
          : `Request failed (HTTP ${response.status})`,
      });
    }

    const contentType = response.headers["content-type"] ?? "";
    if (jsonBody === undefined && contentType.toLowerCase().includes("text/html")) {
      return yield* new BotSyncClientError({
        status: 404,
        message: "This machine does not support bot sync.",
      });
    }

    return yield* input.decode(jsonBody).pipe(
      Effect.mapError(
        (cause) =>
          new BotSyncClientError({
            status: response.status,
            message: "Invalid bot sync response.",
            cause,
          }),
      ),
    );
  }
}, Effect.scoped);

const fetchStatusFromPrepared = Effect.fn("botSync.fetchStatusFromPrepared")(function* (
  prepared: PreparedConnection,
) {
  const result = yield* executeBotSyncJson({
    prepared,
    method: "GET",
    path: BOT_SYNC_STATUS_ROUTE,
    decode: decodeStatus,
  }).pipe(Effect.result);
  if (result._tag === "Success") return result.success;
  if (result.failure.status === 404) return null;
  return undefined;
});

interface PeerWorkFetchRecord {
  readonly fetchedAtMs: number;
  readonly snapshots: ReadonlyArray<BotPeerWorkSnapshot>;
}

const EMPTY_PEER_WORK_RECORD: PeerWorkFetchRecord = {
  fetchedAtMs: 0,
  snapshots: EMPTY_PEER_WORK,
};

function samePeerWorkSnapshots(
  left: ReadonlyArray<BotPeerWorkSnapshot>,
  right: ReadonlyArray<BotPeerWorkSnapshot>,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (snapshot, index) =>
        snapshot.sourceEnvironmentId === right[index]?.sourceEnvironmentId &&
        snapshot.contentHash === right[index]?.contentHash &&
        snapshot.capturedAt === right[index]?.capturedAt,
    )
  );
}

const fetchPeerWorkFromPrepared = Effect.fn("botSync.fetchPeerWorkFromPrepared")(function* (
  prepared: PreparedConnection,
) {
  const result = yield* executeBotSyncJson({
    prepared,
    method: "GET",
    path: BOT_SYNC_PEER_WORK_ROUTE,
    decode: decodePeerWork,
  }).pipe(Effect.result);
  if (result._tag === "Success") {
    return {
      fetchedAtMs: yield* Clock.currentTimeMillis,
      snapshots: result.success.snapshots,
    } satisfies PeerWorkFetchRecord;
  }
  if (result.failure.status === 404) {
    return {
      fetchedAtMs: yield* Clock.currentTimeMillis,
      snapshots: EMPTY_PEER_WORK,
    } satisfies PeerWorkFetchRecord;
  }
  return undefined;
});

const runInEnvironment = Effect.fn("botSync.runInEnvironment")(function* <A>(input: {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly bodyJson?: string;
  readonly decode: (raw: unknown) => Effect.Effect<A, unknown>;
}) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  return yield* registry
    .run(
      input.environmentId,
      Effect.gen(function* () {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const prepared = yield* SubscriptionRef.get(supervisor.prepared);
        if (Option.isNone(prepared)) {
          return yield* new BotSyncClientError({
            message: "The environment is not connected.",
          });
        }
        return yield* executeBotSyncJson({
          prepared: prepared.value,
          method: input.method,
          path: input.path,
          ...(input.bodyJson === undefined ? {} : { bodyJson: input.bodyJson }),
          decode: input.decode,
        });
      }),
    )
    .pipe(
      Effect.catchTags({
        EnvironmentNotRegisteredError: (cause) =>
          new BotSyncClientError({ message: "The environment is not available.", cause }),
      }),
    );
});

function pickNewerStatus(
  polled: BotSyncStatus | null,
  override: BotSyncStatus | null,
): BotSyncStatus | null {
  if (override === null) return polled;
  if (polled === null) return override;
  const polledMs = Date.parse(polled.serverTime);
  const overrideMs = Date.parse(override.serverTime);
  if (Number.isFinite(polledMs) && Number.isFinite(overrideMs) && polledMs > overrideMs) {
    return polled;
  }
  return override;
}

export function createBotSyncAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  const overrideStatusAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<BotSyncStatus | null>(null).pipe(
      Atom.withLabel(`bot-sync-override:${environmentId}`),
    ),
  );

  const overridePeerWorkAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<PeerWorkFetchRecord | null>(null).pipe(
      Atom.withLabel(`bot-sync-peer-work-override:${environmentId}`),
    ),
  );

  const pollAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            return SubscriptionRef.changes(supervisor.prepared).pipe(
              Stream.switchMap((prepared) => {
                if (Option.isNone(prepared)) return Stream.empty;
                return Stream.concat(
                  Stream.fromEffect(fetchStatusFromPrepared(prepared.value)),
                  Stream.fromSchedule(Schedule.spaced(BOT_SYNC_POLL_INTERVAL)).pipe(
                    Stream.mapEffect(() => fetchStatusFromPrepared(prepared.value)),
                  ),
                ).pipe(
                  Stream.filter((value): value is BotSyncStatus | null => value !== undefined),
                );
              }),
            );
          }),
        ),
      ),
      { initialValue: null as BotSyncStatus | null },
    ),
  );

  const peerWorkPollAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          Effect.gen(function* () {
            const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            return SubscriptionRef.changes(supervisor.prepared).pipe(
              Stream.switchMap((prepared) => {
                if (Option.isNone(prepared)) return Stream.empty;
                return Stream.concat(
                  Stream.fromEffect(fetchPeerWorkFromPrepared(prepared.value)),
                  Stream.fromSchedule(Schedule.spaced(BOT_SYNC_PEER_WORK_POLL_INTERVAL)).pipe(
                    Stream.mapEffect(() => fetchPeerWorkFromPrepared(prepared.value)),
                  ),
                ).pipe(
                  Stream.filter((value): value is PeerWorkFetchRecord => value !== undefined),
                  Stream.changesWith((left, right) =>
                    samePeerWorkSnapshots(left.snapshots, right.snapshots),
                  ),
                );
              }),
            );
          }),
        ),
      ),
      { initialValue: EMPTY_PEER_WORK_RECORD },
    ),
  );

  /** Latest known BotSyncStatus for an environment; survives disconnects so failover target lookup works. */
  const statusValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): BotSyncStatus | null => {
      const polled = AsyncResult.getOrElse(get(pollAtom(environmentId)), () => null);
      const override = get(overrideStatusAtom(environmentId));
      return pickNewerStatus(polled, override);
    }).pipe(Atom.withLabel(`bot-sync-status:${environmentId}`)),
  );

  /** Lightweight peer coding/token snapshots stored on an environment; survives disconnects. */
  const peerWorkValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<BotPeerWorkSnapshot> => {
      const polled = AsyncResult.getOrElse(
        get(peerWorkPollAtom(environmentId)),
        () => EMPTY_PEER_WORK_RECORD,
      );
      const override = get(overridePeerWorkAtom(environmentId));
      const chosen =
        override !== null && override.fetchedAtMs >= polled.fetchedAtMs
          ? override.snapshots
          : polled.snapshots;
      const previous = Option.getOrNull(get.self<ReadonlyArray<BotPeerWorkSnapshot>>());
      return previous !== null && samePeerWorkSnapshots(previous, chosen) ? previous : chosen;
    }).pipe(Atom.withLabel(`bot-sync-peer-work:${environmentId}`)),
  );

  const refreshPeerWorkOne = Effect.fn("botSync.refreshPeerWorkOne")(function* (
    environmentId: EnvironmentId,
    registry: AtomRegistry.AtomRegistry,
  ) {
    const fetched = yield* runInEnvironment({
      environmentId,
      method: "GET",
      path: BOT_SYNC_PEER_WORK_ROUTE,
      decode: decodePeerWork,
    }).pipe(Effect.result);
    if (fetched._tag === "Success") {
      registry.set(overridePeerWorkAtom(environmentId), {
        fetchedAtMs: yield* Clock.currentTimeMillis,
        snapshots: fetched.success.snapshots,
      });
    } else if (fetched.failure.status === 404) {
      registry.set(overridePeerWorkAtom(environmentId), {
        fetchedAtMs: yield* Clock.currentTimeMillis,
        snapshots: EMPTY_PEER_WORK,
      });
    }
  });

  const refreshOne = Effect.fn("botSync.refreshOne")(function* (
    environmentId: EnvironmentId,
    registry: AtomRegistry.AtomRegistry,
  ) {
    const fetched = yield* runInEnvironment({
      environmentId,
      method: "GET",
      path: BOT_SYNC_STATUS_ROUTE,
      decode: decodeStatus,
    }).pipe(Effect.result);
    if (fetched._tag === "Success") {
      registry.set(overrideStatusAtom(environmentId), fetched.success);
      yield* refreshPeerWorkOne(environmentId, registry).pipe(Effect.ignoreCause);
      return fetched.success;
    }
    return null;
  });

  const refreshStatus = createRuntimeCommand(runtime, {
    label: "bot-sync:refresh-status",
    execute: Effect.fn("botSync.refreshStatus")(function* (
      environmentId: EnvironmentId,
      registry: AtomRegistry.AtomRegistry,
    ) {
      const status = yield* runInEnvironment({
        environmentId,
        method: "GET",
        path: BOT_SYNC_STATUS_ROUTE,
        decode: decodeStatus,
      });
      registry.set(overrideStatusAtom(environmentId), status);
      return status;
    }),
  });

  const probeConnectedCandidate = Effect.fn("botSync.probeConnectedCandidate")(function* (
    targetEnvironmentId: EnvironmentId,
    candidate: BotSyncCandidate,
  ) {
    if (!candidate.eligible) return candidate;
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const probed = yield* registry
      .run(
        candidate.environmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const prepared = yield* SubscriptionRef.get(supervisor.prepared);
          if (Option.isNone(prepared)) return undefined;
          return yield* fetchStatusFromPrepared(prepared.value).pipe(
            Effect.timeout("3 seconds"),
            Effect.orElseSucceed(() => undefined),
          );
        }),
      )
      .pipe(Effect.orElseSucceed(() => undefined));
    if (probed === null) {
      return {
        ...candidate,
        eligible: false,
        ineligibleReason: BOT_SYNC_INELIGIBLE_UNSUPPORTED_VERSION,
      };
    }
    if (
      probed !== undefined &&
      probed.enabled &&
      probed.peerEnvironmentId !== null &&
      probed.peerEnvironmentId !== targetEnvironmentId
    ) {
      return {
        ...candidate,
        eligible: false,
        ineligibleReason: BOT_SYNC_INELIGIBLE_PAIRED_ELSEWHERE,
      };
    }
    return candidate;
  });

  const loadCandidates = createRuntimeCommand(runtime, {
    label: "bot-sync:load-candidates",
    execute: Effect.fn("botSync.loadCandidates")(function* (environmentId: EnvironmentId) {
      const result = yield* runInEnvironment({
        environmentId,
        method: "GET",
        path: BOT_SYNC_CANDIDATES_ROUTE,
        decode: decodeCandidates,
      });
      const candidates = yield* Effect.forEach(
        result.candidates,
        (candidate) => probeConnectedCandidate(environmentId, candidate),
        { concurrency: "unbounded" },
      );
      return { candidates };
    }),
  });

  const pair = createRuntimeCommand(runtime, {
    label: "bot-sync:pair",
    execute: Effect.fn("botSync.pair")(function* (
      input: {
        readonly environmentId: EnvironmentId;
        readonly request: BotSyncPairInput;
      },
      registry: AtomRegistry.AtomRegistry,
    ) {
      const bodyJson = yield* encodePairInput(input.request).pipe(
        Effect.mapError(
          (cause) => new BotSyncClientError({ message: "Invalid pairing parameters.", cause }),
        ),
      );
      const status = yield* runInEnvironment({
        environmentId: input.environmentId,
        method: "POST",
        path: BOT_SYNC_PAIR_ROUTE,
        bodyJson,
        decode: decodeStatus,
      });
      registry.set(overrideStatusAtom(input.environmentId), status);
      yield* refreshPeerWorkOne(input.environmentId, registry).pipe(Effect.ignoreCause);
      yield* refreshOne(input.request.peerEnvironmentId, registry).pipe(Effect.ignoreCause);
      return status;
    }),
  });

  const unpair = createRuntimeCommand(runtime, {
    label: "bot-sync:unpair",
    execute: Effect.fn("botSync.unpair")(function* (
      environmentId: EnvironmentId,
      registry: AtomRegistry.AtomRegistry,
    ) {
      const previousPeer = registry.get(statusValueAtom(environmentId))?.peerEnvironmentId ?? null;
      const status = yield* runInEnvironment({
        environmentId,
        method: "POST",
        path: BOT_SYNC_UNPAIR_ROUTE,
        decode: decodeStatus,
      });
      registry.set(overrideStatusAtom(environmentId), status);
      yield* refreshPeerWorkOne(environmentId, registry).pipe(Effect.ignoreCause);
      if (previousPeer !== null) {
        yield* refreshOne(previousPeer, registry).pipe(Effect.ignoreCause);
      }
      return status;
    }),
  });

  const failover = createRuntimeCommand(runtime, {
    label: "bot-sync:failover",
    execute: Effect.fn("botSync.failover")(function* (
      input: {
        readonly environmentId: EnvironmentId;
        readonly request: BotSyncFailoverInput;
      },
      registry: AtomRegistry.AtomRegistry,
    ) {
      const bodyJson = yield* encodeFailoverInput(input.request).pipe(
        Effect.mapError(
          (cause) => new BotSyncClientError({ message: "Invalid failover parameters.", cause }),
        ),
      );
      const status = yield* runInEnvironment({
        environmentId: input.environmentId,
        method: "POST",
        path: BOT_SYNC_FAILOVER_ROUTE,
        bodyJson,
        decode: decodeStatus,
      });
      registry.set(overrideStatusAtom(input.environmentId), status);
      if (status.peerEnvironmentId !== null) {
        yield* refreshOne(status.peerEnvironmentId, registry).pipe(Effect.ignoreCause);
      }
      return status;
    }),
  });

  const syncNow = createRuntimeCommand(runtime, {
    label: "bot-sync:sync-now",
    execute: Effect.fn("botSync.syncNow")(function* (
      environmentId: EnvironmentId,
      registry: AtomRegistry.AtomRegistry,
    ) {
      const status = yield* runInEnvironment({
        environmentId,
        method: "POST",
        path: BOT_SYNC_SYNC_NOW_ROUTE,
        decode: decodeStatus,
      });
      registry.set(overrideStatusAtom(environmentId), status);
      yield* refreshPeerWorkOne(environmentId, registry).pipe(Effect.ignoreCause);
      if (status.peerEnvironmentId !== null) {
        yield* refreshOne(status.peerEnvironmentId, registry).pipe(Effect.ignoreCause);
      }
      return status;
    }),
  });

  return {
    statusValueAtom,
    peerWorkValueAtom,
    refreshStatus,
    loadCandidates,
    pair,
    unpair,
    failover,
    syncNow,
  };
}
