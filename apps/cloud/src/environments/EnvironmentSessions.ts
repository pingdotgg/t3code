import {
  CABRICODE_CLOUD_REVOKE_TYP,
  type RelayCloudRevokeActorProofPayload,
} from "@t3tools/contracts/cabricodeEnvironment";
import { EnvironmentConnectHttpClientApi } from "@t3tools/contracts/environmentConnectHttp";
import { and, asc, eq, isNull, lt, ne, type SQL, sql } from "drizzle-orm";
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
import { environmentLinks, pendingActorRevocations } from "../persistence/schema.ts";
import { ALL_GRANTEES, RECONNECTED, type Tunnel } from "../tunnel/Tunnel.ts";
import * as TunnelRegistry from "../tunnel/TunnelRegistry.ts";
import { diagnoseEndpointFailure } from "./endpointFailure.ts";
import { managedEndpoint } from "./TunnelAllocations.ts";

const REVOKE_TIMEOUT = "3 seconds";
const MAX_CONCURRENT_MACHINES = 32;

/** One linked machine. */
interface SessionHost {
  readonly orgId: string;
  readonly environmentId: string;
  readonly endpointKey: string;
  readonly ownerUserId: string;
  readonly hostSubjectUserId: string | null;
}
export const sessionHostColumns = {
  orgId: environmentLinks.orgId,
  environmentId: environmentLinks.environmentId,
  endpointKey: environmentLinks.endpointKey,
  ownerUserId: environmentLinks.ownerUserId,
  hostSubjectUserId: environmentLinks.hostSubjectUserId,
};

/**
 * The only `sub` the machine accepts: whoever linked it, also after it was handed over. It says
 * nothing about who may reach the machine, which `ownerUserId` and the grants decide.
 */
export const hostSubjectOf = (host: Pick<SessionHost, "ownerUserId" | "hostSubjectUserId">) =>
  host.hostSubjectUserId ?? host.ownerUserId;

/** Past the 30 days a session of a machine lasts, there is nothing left for it to end. */
const PENDING_RETENTION_DAYS = 31;

/** `revoked` counts sessions and pairing links; the rest is why the machine did not confirm. */
type Outcome =
  | { readonly type: "ended"; readonly revoked: number }
  /** It runs a version without the route. Older ones never had grantees, a downgraded one may. */
  | { readonly type: "unsupported" }
  | { readonly type: "failed"; readonly code: string };
const endedSome = (outcome: Outcome) => outcome.type === "ended" && outcome.revoked > 0;

/** What one machine still has to end, as the transaction that ended the access stored it. */
interface QueuedRevocation {
  readonly host: SessionHost;
  readonly actor: string;
  readonly requestId: string;
  /** The audit log says how it went, whatever came of it. */
  readonly reported: boolean;
}

const pending = pendingActorRevocations;

type Revocation = Pick<QueuedRevocation, "host" | "actor">;
const pendingKey = ({ host, actor }: Revocation) => `${host.endpointKey} ${actor}`;

const store = async (
  tx: CloudDb.CloudDatabase,
  revocations: ReadonlyArray<Revocation>,
  reason: string,
): Promise<ReadonlyArray<QueuedRevocation>> => {
  // In one order for everyone, so two changes that share machines cannot wait for each other.
  const byKey = new Map(revocations.map((revocation) => [pendingKey(revocation), revocation]));
  const sorted = [...byKey.keys()].sort();
  const queued: Array<QueuedRevocation> = [];
  for (let start = 0; start < sorted.length; start += 1_000) {
    const rows = await tx
      .insert(pending)
      .values(
        sorted.slice(start, start + 1_000).map((key) => {
          const { host, actor } = byKey.get(key)!;
          const { endpointKey, orgId, environmentId, ownerUserId } = host;
          return { endpointKey, actor, orgId, environmentId, ownerUserId, reason };
        }),
      )
      .onConflictDoUpdate({
        target: [pending.endpointKey, pending.actor],
        set: {
          orgId: sql`excluded.org_id`,
          ownerUserId: sql`excluded.owner_user_id`,
          reason,
          requestId: sql`gen_random_uuid()`,
          queuedAt: sql`now()`,
          attemptCount: 0,
          lastError: null,
        },
      })
      .returning({
        endpointKey: pending.endpointKey,
        actor: pending.actor,
        requestId: pending.requestId,
      });
    for (const { endpointKey, actor, requestId } of rows) {
      const { host } = byKey.get(`${endpointKey} ${actor}`)!;
      queued.push({ host, actor, requestId, reported: true });
    }
  }
  return queued;
};

/**
 * Stores whose sessions these machines have to end: one person's, or every grantee's without
 * `actorUserId`. Call it last in the transaction that ends the access, because of what it locks,
 * and `deliver` once it committed.
 */
export const queueRevocations = (
  tx: CloudDb.CloudDatabase,
  {
    hosts,
    actorUserId: actor = ALL_GRANTEES,
    reason,
  }: {
    readonly hosts: ReadonlyArray<SessionHost>;
    readonly actorUserId?: string | undefined;
    readonly reason: string;
  },
) =>
  store(
    tx,
    hosts.map((host) => ({ host, actor })),
    reason,
  );

export const selectHosts = (tx: CloudDb.CloudDatabase, match: SQL | undefined) =>
  tx
    .select(sessionHostColumns)
    .from(environmentLinks)
    .where(
      and(
        match,
        isNull(environmentLinks.revokedAt),
        // The cloud reaches no other machine.
        eq(environmentLinks.managedTunnelsEnabled, true),
      ),
    )
    .orderBy(asc(environmentLinks.id));

/** On every machine, in one org or in all. */
export const queueRevocationsEverywhere = async (
  tx: CloudDb.CloudDatabase,
  input: {
    readonly actorUserId: string;
    readonly orgId?: string | undefined;
    /** Also on the machines they own, where it ends the sessions the cloud gave them. */
    readonly ownMachines?: boolean;
    readonly reason: string;
  },
): Promise<ReadonlyArray<QueuedRevocation>> => {
  const hosts = await selectHosts(
    tx,
    and(
      // Its owner is never a grantee.
      input.ownMachines ? undefined : ne(environmentLinks.ownerUserId, input.actorUserId),
      input.orgId === undefined ? undefined : eq(environmentLinks.orgId, input.orgId),
    ),
  );
  // Most of these machines, and their orgs' logs, never knew this person.
  return (await queueRevocations(tx, { ...input, hosts })).map((revocation) => ({
    ...revocation,
    reported: revocation.host.ownerUserId === input.actorUserId,
  }));
};

/**
 * For someone who loses an org, or everything: their sessions on others' machines, and everyone's
 * on theirs, which stop working and whose tunnels `deliver` must close.
 */
export const queueDeparture = async (
  tx: CloudDb.CloudDatabase,
  input: { readonly userId: string; readonly orgId?: string; readonly reason: string },
) => {
  const { userId, orgId, reason } = input;
  const hosts = await selectHosts(
    tx,
    orgId === undefined ? undefined : eq(environmentLinks.orgId, orgId),
  );
  const queued = await store(
    tx,
    hosts.map((host) => ({ host, actor: host.ownerUserId === userId ? ALL_GRANTEES : userId })),
    reason,
  );
  return {
    // Most of the others' machines, and their orgs' logs, never knew this person.
    queued: queued.map((revocation) => ({
      ...revocation,
      reported: revocation.actor === ALL_GRANTEES,
    })),
    closing: hosts.filter(({ ownerUserId }) => ownerUserId === userId),
  };
};

export const pruneRevocations = async (db: CloudDb.CloudDatabase): Promise<void> => {
  await db
    .delete(pending)
    .where(
      lt(pending.queuedAt, sql`now() - make_interval(days => ${PENDING_RETENTION_DAYS}::int)`),
    );
};

interface EndedBy {
  /** Null when the server did, because the time was up. */
  readonly endedByUserId: string | null;
  readonly headers: AuditHeaders;
}

/**
 * Finishes even when the client hangs up. A change that ends someone's access must not commit and
 * then skip telling the machines.
 */
export const finishAfterHangup = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.forkDetach(effect).pipe(Effect.flatMap(Fiber.join));

/**
 * Ends the sessions machines issued to grantees, which outlive the grant. What a machine does not
 * confirm stays stored, and it is asked again while its tunnel is up and when it connects.
 */
export class EnvironmentSessions extends Context.Service<
  EnvironmentSessions,
  {
    /**
     * Asks the machines that are online, and then closes the tunnels of `closing`: one of them may
     * carry the request. Never fails, because the access has ended already.
     */
    readonly deliver: (
      input: EndedBy & {
        readonly queued: ReadonlyArray<QueuedRevocation>;
        readonly closing?: ReadonlyArray<{ readonly endpointKey: string }>;
        readonly closeReason?: TunnelRegistry.CloseReason;
      },
    ) => Effect.Effect<void>;
    /**
     * Sends what the machine has not confirmed yet. True once visitors may use it: nothing stored
     * is left, by name or for every grantee. The sweep on connecting is only waited for.
     */
    readonly retryPending: (host: SessionHost, tunnel: Tunnel) => Effect.Effect<boolean>;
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
            sub: hostSubjectOf(host),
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
        Effect.map(({ revokedSessions, revokedLinks }): Outcome => ({
          type: "ended",
          revoked: revokedSessions + revokedLinks,
        })),
        Effect.catch((cause) => {
          const { endpointStatus, endpointFailure } = diagnoseEndpointFailure(cause);
          return Effect.succeed<Outcome>(
            // Asking a host without the route again would not help.
            endpointStatus === 404
              ? { type: "unsupported" }
              : {
                  type: "failed",
                  code: endpointStatus ? `${endpointFailure}:${endpointStatus}` : endpointFailure,
                },
          );
        }),
        Effect.timeoutOrElse({
          duration: REVOKE_TIMEOUT,
          orElse: () => Effect.succeed<Outcome>({ type: "failed", code: "timeout" }),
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
              revoked: outcome.type === "ended" ? outcome.revoked : 0,
              delivered: outcome.type === "ended",
              ...(outcome.type === "unsupported" && { unsupported: true }),
            },
            headers: by?.headers,
          }),
        )
        .pipe(Effect.catch((error) => Effect.logError("Audit entry was not written", error)));

    /** Asks for one stored revocation, and forgets it once the machine confirmed. */
    const send = Effect.fnUntraced(function* ({ host, actor, requestId }: QueuedRevocation) {
      const outcome = yield* ask(host, actor);
      // The same access may have ended again meanwhile, which this answer says nothing about.
      const same = and(
        eq(pending.endpointKey, host.endpointKey),
        eq(pending.actor, actor),
        eq(pending.requestId, requestId),
      );
      yield* db
        .run("settle-revocation", (tx): PromiseLike<unknown> =>
          outcome.type === "failed"
            ? tx
                .update(pending)
                .set({ attemptCount: sql`${pending.attemptCount} + 1`, lastError: outcome.code })
                .where(same)
            : tx.delete(pending).where(same),
        )
        .pipe(Effect.catch((error) => Effect.logError("Revocation was not settled", error)));
      return outcome;
    });

    return EnvironmentSessions.of({
      deliver: Effect.fn("EnvironmentSessions.deliver")(function* ({
        queued,
        closing = [],
        closeReason = "revoked",
        ...by
      }) {
        yield* Effect.forEach(
          queued,
          Effect.fnUntraced(function* (revocation) {
            const { host, actor, reported } = revocation;
            const outcome: Outcome =
              tunnels.get(host.endpointKey) === undefined
                ? { type: "failed", code: "offline" }
                : yield* send(revocation);
            if (reported || endedSome(outcome)) yield* record(host, actor, outcome, by);
          }),
          { concurrency: MAX_CONCURRENT_MACHINES, discard: true },
        );
        for (const { endpointKey } of closing) yield* tunnels.close(endpointKey, closeReason);
      }),
      retryPending: Effect.fn("EnvironmentSessions.retryPending")(
        function* (host, tunnel) {
          // Before what is stored: that names people, and reaches devices this one leaves alone.
          if (tunnel.needsSweep) {
            const outcome = yield* ask(host, RECONNECTED);
            tunnel.needsSweep = outcome.type === "failed";
            if (endedSome(outcome)) yield* record(host, RECONNECTED, outcome, null);
          }
          const load = db.run("list-pending-revocations", (tx) =>
            tx
              .select({ actor: pending.actor, requestId: pending.requestId })
              .from(pending)
              .where(eq(pending.endpointKey, host.endpointKey)),
          );
          const stored = yield* load;
          if (stored.length === 0) return true;
          yield* Effect.forEach(
            stored,
            Effect.fnUntraced(function* ({ actor, requestId }) {
              const outcome = yield* send({ host, actor, requestId, reported: false });
              if (endedSome(outcome)) yield* record(host, actor, outcome, null);
            }),
            { concurrency: MAX_CONCURRENT_MACHINES, discard: true },
          );
          return (yield* load).length === 0;
        },
        Effect.catch((error) =>
          Effect.logError("Pending revocations were not read", error).pipe(Effect.as(false)),
        ),
      ),
    });
  }),
);
