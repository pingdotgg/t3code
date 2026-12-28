import {
  CABRICODE_CLOUD_REVOKE_TYP,
  type RelayCloudRevokeActorProofPayload,
} from "@t3tools/contracts/cabricodeEnvironment";
import { EnvironmentConnectHttpClientApi } from "@t3tools/contracts/environmentConnectHttp";
import { and, eq, isNull, ne } from "drizzle-orm";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import * as CloudMintSigner from "../auth/CloudMintSigner.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { environmentLinks } from "../persistence/schema.ts";
import { ALL_GRANTEES, RECONNECTED, type Tunnel } from "../tunnel/Tunnel.ts";
import * as TunnelRegistry from "../tunnel/TunnelRegistry.ts";
import { diagnoseEndpointFailure } from "./endpointFailure.ts";
import { managedEndpoint } from "./TunnelAllocations.ts";

const REVOKE_TIMEOUT = "3 seconds";
const MAX_CONCURRENT_MACHINES = 32;

/** One linked machine. */
export interface SessionHost {
  readonly orgId: string;
  readonly environmentId: string;
  readonly endpointKey: string;
  readonly ownerUserId: string;
}
export const sessionHostColumns = {
  orgId: environmentLinks.orgId,
  environmentId: environmentLinks.environmentId,
  endpointKey: environmentLinks.endpointKey,
  ownerUserId: environmentLinks.ownerUserId,
};

/** The machine runs a version without the route. Older ones never had grantees, a downgraded one may. */
const UNSUPPORTED = "unsupported";
type Outcome = number | typeof UNSUPPORTED | null;
const endedSome = (outcome: Outcome) => typeof outcome === "number" && outcome > 0;

interface EndedBy {
  readonly endedByUserId: string;
  readonly headers: AuditHeaders;
}

/**
 * Finishes even when the client hangs up. A change that ends someone's access must not commit and
 * then skip telling the machines.
 */
export const finishAfterHangup = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.forkDetach(effect).pipe(Effect.flatMap(Fiber.join));

/**
 * Ends the sessions machines issued to grantees, which outlive the grant. A machine that does not
 * confirm is asked again while its tunnel is up, and each new tunnel starts by ending them all.
 * Call after the change is stored, and before closing the tunnel that carries the request.
 */
export class EnvironmentSessions extends Context.Service<
  EnvironmentSessions,
  {
    /** On these machines, for one grantee, or for every grantee when `actorUserId` is absent. */
    readonly endActorSessions: (
      input: EndedBy & {
        readonly hosts: ReadonlyArray<SessionHost>;
        readonly actorUserId?: string;
      },
    ) => Effect.Effect<void>;
    /** On every machine, in one org or in all. Those that are offline hear it when they connect. */
    readonly endActorSessionsEverywhere: (
      input: EndedBy & {
        readonly actorUserId: string;
        readonly orgId?: string;
        /** Also on the machines they own, where it ends the sessions the cloud gave them. */
        readonly ownMachines?: boolean;
      },
    ) => Effect.Effect<void, CloudDb.CloudDbError>;
    /** Sends what the machine has not confirmed yet. */
    readonly retryPending: (host: SessionHost, tunnel: Tunnel) => Effect.Effect<void>;
  }
>()("@cabricode/cloud/environments/EnvironmentSessions") {}

export const layer = Layer.effect(
  EnvironmentSessions,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const mint = yield* CloudMintSigner.CloudMintSigner;
    const random = yield* SecureRandom.SecureRandom;
    const httpClient = yield* HttpClient.HttpClient;
    const tunnels = yield* TunnelRegistry.TunnelRegistry;

    /**
     * What machines missed while they were offline, by endpoint key. The sweep on connecting ends
     * sessions, but not a request that awaits approval, which this does.
     * shortcut: held in memory, so a restart forgets it; such a request lasts 10 minutes, and
     * storing it takes a table.
     */
    const missed = new Map<string, Set<string>>();

    /** How many sessions and pairing links ended, or null when the machine did not confirm. */
    const ask = Effect.fn("EnvironmentSessions.ask")(function* (host: SessionHost, actor: string) {
      const now = yield* DateTime.now;
      const iat = Math.floor(now.epochMilliseconds / 1_000);
      const uuid = random.uuidV4().pipe(Effect.orDie);
      const proof = yield* mint
        .sign({
          typ: CABRICODE_CLOUD_REVOKE_TYP,
          payload: {
            iss: config.publicOrigin,
            aud: `t3-env:${host.environmentId}`,
            sub: host.ownerUserId,
            jti: yield* uuid,
            iat,
            exp: iat + 2 * 60,
            // Decoded when it was linked.
            environmentId: host.environmentId as RelayCloudRevokeActorProofPayload["environmentId"],
            nonce: yield* uuid,
            scope: ["environment:revoke-actor"],
            ...(actor === RECONNECTED
              ? { keepAwaitingApproval: true }
              : actor === ALL_GRANTEES
                ? {}
                : { actorUserId: actor }),
          } satisfies RelayCloudRevokeActorProofPayload,
        })
        .pipe(Effect.orDie);
      const client = yield* HttpApiClient.make(EnvironmentConnectHttpClientApi, {
        baseUrl: managedEndpoint(config, host.endpointKey).httpBaseUrl,
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      return yield* client.connect.cabricodeRevokeActor({ payload: { proof } }).pipe(
        Effect.map(({ revokedSessions, revokedLinks }) => revokedSessions + revokedLinks),
        // Asking a host without the route again would not help.
        Effect.catch((cause) =>
          Effect.succeed<Outcome>(
            diagnoseEndpointFailure(cause).endpointStatus === 404 ? UNSUPPORTED : null,
          ),
        ),
        Effect.timeoutOrElse({
          duration: REVOKE_TIMEOUT,
          orElse: () => Effect.succeed(null),
        }),
      );
    });

    /** Never fails: the access has ended already, and the caller still has tunnels to close. */
    const record = (host: SessionHost, actor: string, outcome: Outcome, by: EndedBy | null) =>
      db
        .run("audit-revoked-sessions", (tx) =>
          recordAudit(tx, {
            action: "environment.sessions_revoked",
            orgId: host.orgId,
            actorUserId: by?.endedByUserId ?? null,
            targetType: "environment",
            targetId: host.environmentId,
            metadata: {
              actorUserId: actor === ALL_GRANTEES || actor === RECONNECTED ? null : actor,
              revoked: typeof outcome === "number" ? outcome : 0,
              delivered: typeof outcome === "number",
              ...(outcome === UNSUPPORTED && { unsupported: true }),
            },
            headers: by?.headers,
          }),
        )
        .pipe(Effect.catch((error) => Effect.logError("Audit entry was not written", error)));

    /** On the tunnel that is up by now, or for the one that attaches later. */
    const queue = ({ endpointKey }: SessionHost, actor: string) => {
      const pending =
        tunnels.get(endpointKey)?.pendingRevocations ?? missed.get(endpointKey) ?? new Set();
      pending.add(actor);
      if (tunnels.get(endpointKey) === undefined) missed.set(endpointKey, pending);
    };

    const askOrQueue = Effect.fnUntraced(function* (host: SessionHost, actor: string) {
      const outcome = yield* ask(host, actor);
      if (outcome === null) queue(host, actor);
      return outcome;
    });

    return EnvironmentSessions.of({
      endActorSessions: Effect.fn("EnvironmentSessions.endActorSessions")(
        ({ hosts, actorUserId = ALL_GRANTEES, ...by }) =>
          Effect.forEach(
            hosts,
            (host) =>
              askOrQueue(host, actorUserId).pipe(
                Effect.flatMap((outcome) => record(host, actorUserId, outcome, by)),
              ),
            { concurrency: MAX_CONCURRENT_MACHINES, discard: true },
          ),
      ),
      endActorSessionsEverywhere: Effect.fn("EnvironmentSessions.endActorSessionsEverywhere")(
        function* ({ actorUserId, orgId, ownMachines = false, ...by }) {
          const linked = yield* db.run("list-session-hosts", (tx) =>
            tx
              .select(sessionHostColumns)
              .from(environmentLinks)
              .where(
                and(
                  isNull(environmentLinks.revokedAt),
                  // Its owner is never a grantee.
                  ownMachines ? undefined : ne(environmentLinks.ownerUserId, actorUserId),
                  orgId === undefined ? undefined : eq(environmentLinks.orgId, orgId),
                ),
              ),
          );
          const isOnline = ({ endpointKey }: SessionHost) => tunnels.get(endpointKey) !== undefined;
          for (const host of linked) if (!isOnline(host)) queue(host, actorUserId);
          yield* Effect.forEach(
            linked.filter(isOnline),
            (host) =>
              askOrQueue(host, actorUserId).pipe(
                // Most of these machines, and their orgs' logs, never knew this person.
                Effect.flatMap((outcome) =>
                  host.ownerUserId === actorUserId || endedSome(outcome)
                    ? record(host, actorUserId, outcome, by)
                    : Effect.void,
                ),
              ),
            { concurrency: MAX_CONCURRENT_MACHINES, discard: true },
          );
        },
      ),
      retryPending: Effect.fn("EnvironmentSessions.retryPending")(function* (host, tunnel) {
        const { pendingRevocations: pending } = tunnel;
        const actors = new Set([...pending, ...(missed.get(host.endpointKey) ?? [])]);
        missed.delete(host.endpointKey);
        // Before asking: one added meanwhile may be about a session the machine issued since.
        pending.clear();
        yield* Effect.forEach(
          actors,
          (actor) =>
            askOrQueue(host, actor).pipe(
              Effect.flatMap((outcome) =>
                endedSome(outcome) ? record(host, actor, outcome, null) : Effect.void,
              ),
            ),
          { concurrency: MAX_CONCURRENT_MACHINES, discard: true },
        );
      }),
    });
  }),
);
