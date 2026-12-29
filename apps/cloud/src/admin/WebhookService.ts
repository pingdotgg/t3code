// oxlint-disable effecttsgo/node-builtin-import -- makes ids and secrets inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  CabriCodeWebhook,
  CabriCodeWebhookCreated,
  CabriCodeWebhookCreateInput,
  CabriCodeWebhookDelivery,
  CabriCodeWebhookDeliveryPage,
  CabriCodeWebhookTestResult,
  CabriCodeWebhookUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, desc, eq, isNull, lt, lte, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { recordAudit } from "../auth/audit.ts";
import { decryptSecretWithFallback, encryptSecret, type SecretUse } from "../auth/secretCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { placeOf } from "../outboundAddress.ts";
import { organization } from "../persistence/auth-schema.ts";
import { decodeCursor, encodeCursor, InstantCursor, Uuid } from "../persistence/paging.ts";
import { webhookDeliveries, webhooks } from "../persistence/schema.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isRefusal,
  lockActiveHolder,
  lockHolder,
  makeRequireOrg,
  makeResolveScope,
  makeTransaction,
  managesHolder,
  notFound,
  requireSuperadmin,
  within,
} from "./guards.ts";
import { type Attempt, sendWebhook, webhookUrlProblem } from "./webhookRequest.ts";

const DEFAULT_PAGE_SIZE = 50;
/** The wait after each failed attempt. The one after the last of these is the final one. */
const RETRY_SECONDS = [10, 30, 120, 600];
/** For an attempt whose own time limit fails, so that no receiver holds up a round for good. */
const ATTEMPT_TIMEOUT = "12 seconds";
/** Longer than any attempt takes. One that a restart cut short is made again after it. */
const LEASE = sql`now() + interval '60 seconds'`;
const MAX_WEBHOOKS_AT_ONCE = 20;
/** Of one webhook in a round, so a busy one does not keep the next round from the others. */
const MAX_DELIVERIES_IN_A_ROW = 50;
/** They repeat audit log entries, so they go sooner than those do. */
const RETENTION_DAYS = 30;

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError | CabriCodeValidationError;

/** Sends audit log entries elsewhere. Never returns or logs a secret after its webhook is made. */
export class WebhookService extends Context.Service<
  WebhookService,
  {
    readonly list: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId | undefined,
    ) => Effect.Effect<ReadonlyArray<CabriCodeWebhook>, ReadError>;
    readonly create: (
      caller: AdminCaller,
      input: CabriCodeWebhookCreateInput,
    ) => Effect.Effect<CabriCodeWebhookCreated, WriteError>;
    readonly update: (
      caller: AdminCaller,
      webhookId: string,
      input: CabriCodeWebhookUpdateInput,
    ) => Effect.Effect<CabriCodeWebhook, WriteError>;
    /** Also works while the org is suspended. */
    readonly delete: (caller: AdminCaller, webhookId: string) => Effect.Effect<void, ReadError>;
    /** Sends at once and only once. */
    readonly test: (
      caller: AdminCaller,
      webhookId: string,
    ) => Effect.Effect<CabriCodeWebhookTestResult, WriteError>;
    readonly listDeliveries: (
      caller: AdminCaller,
      webhookId: string,
      query: { readonly limit?: number | undefined; readonly cursor?: string | undefined },
    ) => Effect.Effect<CabriCodeWebhookDeliveryPage, ReadError | CabriCodeValidationError>;
    readonly replayDelivery: (
      caller: AdminCaller,
      target: { readonly webhookId: string; readonly deliveryId: string },
    ) => Effect.Effect<CabriCodeWebhookDelivery, WriteError>;
    /**
     * Attempts what is due now, each webhook's in order. Receivers may see a delivery twice, for
     * example after a restart, and know it by its id. Start the next round without waiting for this
     * one, which lasts as long as the slowest receiver takes.
     */
    readonly deliverPending: Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/admin/WebhookService") {}

/** One round of the worker in `server.ts`, for tests to run when they want it. */
export const deliverPendingWebhooks = Effect.flatMap(
  WebhookService,
  ({ deliverPending }) => deliverPending,
);

export const pruneWebhookDeliveries = async (
  db: CloudDb.CloudDatabase,
  auditRetentionDays: number,
): Promise<void> => {
  const days = Math.min(RETENTION_DAYS, auditRetentionDays);
  await db
    .delete(webhookDeliveries)
    .where(lt(webhookDeliveries.createdAt, sql`now() - make_interval(days => ${days}::int)`));
};

const isUuid = Schema.is(Uuid);
const encodeDeliveryCursor = encodeCursor(InstantCursor);

/** Bound to its webhook: a secret copied to another webhook's row does not decrypt. */
export const webhookSecretUse = (webhookId: string): SecretUse => ({
  purpose: "cabricode:webhook-secret:v1",
  rowId: webhookId,
});

const toWebhook = (row: typeof webhooks.$inferSelect): CabriCodeWebhook => ({
  id: row.id,
  orgId: row.orgId as CabriCodeOrgId | null,
  name: row.name,
  url: row.url,
  events: row.events,
  enabled: row.enabled,
  failureCount: row.failureCount,
  lastDeliveredAt: row.lastDeliveredAt?.toISOString() ?? null,
  lastError: row.lastError,
  createdByUserId: row.createdByUserId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const toDelivery = (row: typeof webhookDeliveries.$inferSelect): CabriCodeWebhookDelivery => ({
  id: row.id,
  webhookId: row.webhookId,
  auditLogId: row.auditLogId,
  eventAction: row.eventAction,
  status: row.status,
  attemptCount: row.attemptCount,
  responseStatus: row.responseStatus,
  lastError: row.lastError,
  nextAttemptAt: row.nextAttemptAt.toISOString(),
  deliveredAt: row.deliveredAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

/** Of `webhookDeliveries` joined with its webhook and that one's org. */
const isDue = and(
  eq(webhookDeliveries.status, "pending"),
  lte(webhookDeliveries.nextAttemptAt, sql`now()`),
  eq(webhooks.enabled, true),
  isNull(organization.suspendedAt),
);

/** The address may hold a token of the receiver's, so the log gets the host alone. */
const hostOf = (url: string) => new URL(url).host;

export const layer = Layer.effect(
  WebhookService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret, previousAuthSecrets, publicOrigin } = yield* CloudConfig.CloudConfig;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);
    const resolveScope = makeResolveScope(db);
    const reach = { loopback: placeOf(new URL(publicOrigin)) === "loopback" };

    const requireUrl = (url: string | undefined) => {
      const problem = url === undefined ? undefined : webhookUrlProblem(url, reach);
      return problem === undefined ? Effect.void : Effect.fail(invalid(problem));
    };

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted" | "tested" | "delivery_replayed",
      webhook: { readonly id: string; readonly orgId: string | null },
      metadata: Readonly<Record<string, unknown>>,
    ) =>
      recordAudit(tx, {
        action: `webhook.${action}`,
        orgId: webhook.orgId,
        actorUserId: caller.principal.userId,
        targetType: "webhook",
        targetId: webhook.id,
        metadata,
        headers: caller.headers,
      });

    /** The webhook, unless the caller does not manage what it belongs to. */
    const findManaged = async (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      webhookId: string,
    ) => {
      const [found] = isUuid(webhookId)
        ? await tx.select().from(webhooks).where(eq(webhooks.id, webhookId))
        : [];
      return found && managesHolder(found.orgId)(caller.principal) ? found : notFound("Webhook");
    };

    /** The same for a change, which has to wait for others and for the org to be active. */
    const lockWebhook = async (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      webhookId: string,
    ) => {
      const found = await findManaged(tx, caller, webhookId);
      if (isRefusal(found)) return found;
      const current = await lockActiveHolder(tx, caller, found.orgId);
      if (isRefusal(current)) return current;
      const [locked] = await tx
        .select()
        .from(webhooks)
        .where(eq(webhooks.id, webhookId))
        // `update` would also wait for everyone who queues a delivery for it.
        .for("no key update");
      return locked ?? notFound("Webhook");
    };

    interface Claimed {
      readonly id: string;
      readonly webhookId: string;
      readonly attemptCount: number;
      readonly payload: unknown;
      readonly url: string;
      readonly secretEncrypted: string;
    }

    /** Takes the next due delivery, which nobody else gets until its lease ends. */
    const claimNext = (webhookId: string) =>
      db.run("claim-webhook-delivery", async (tx): Promise<Claimed | undefined> => {
        const next = tx
          .select({ id: webhookDeliveries.id })
          .from(webhookDeliveries)
          .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
          .leftJoin(organization, eq(organization.id, webhooks.orgId))
          .where(and(eq(webhookDeliveries.webhookId, webhookId), isDue))
          .orderBy(asc(webhookDeliveries.nextAttemptAt), asc(webhookDeliveries.createdAt))
          .limit(1)
          .for("update", { of: webhookDeliveries, skipLocked: true });
        const [claimed] = await tx
          .update(webhookDeliveries)
          .set({ attemptCount: sql`${webhookDeliveries.attemptCount} + 1`, nextAttemptAt: LEASE })
          .from(webhooks)
          .where(and(eq(webhookDeliveries.id, next), eq(webhooks.id, webhookDeliveries.webhookId)))
          .returning({
            id: webhookDeliveries.id,
            webhookId: webhookDeliveries.webhookId,
            attemptCount: webhookDeliveries.attemptCount,
            payload: webhookDeliveries.payload,
            url: webhooks.url,
            secretEncrypted: webhooks.secretEncrypted,
          });
        return claimed;
      });

    const settle = (claimed: Claimed, attempt: Attempt, retrySeconds: number | undefined) =>
      db.transaction("settle-webhook-delivery", async (tx) => {
        const worked = attempt.error === null;
        // The webhook first, as deleting it locks it before its deliveries.
        await tx
          .update(webhooks)
          .set(
            worked
              ? { failureCount: 0, lastError: null, lastDeliveredAt: sql`now()` }
              : { failureCount: sql`${webhooks.failureCount} + 1`, lastError: attempt.error },
          )
          .where(eq(webhooks.id, claimed.webhookId));
        await tx
          .update(webhookDeliveries)
          .set({
            responseStatus: attempt.status,
            lastError: attempt.error,
            ...(worked
              ? { status: "delivered", deliveredAt: sql`now()` }
              : retrySeconds === undefined
                ? { status: "failed" }
                : { nextAttemptAt: sql`now() + make_interval(secs => ${retrySeconds})` }),
          })
          .where(
            and(
              eq(webhookDeliveries.id, claimed.id),
              // Not one that was replayed meanwhile, which starts over.
              eq(webhookDeliveries.status, "pending"),
              eq(webhookDeliveries.attemptCount, claimed.attemptCount),
            ),
          );
      });

    const attempt = (claimed: Claimed) =>
      Effect.try({
        try: () =>
          decryptSecretWithFallback(
            authSecret,
            previousAuthSecrets,
            webhookSecretUse(claimed.webhookId),
            claimed.secretEncrypted,
          ).plaintext,
        catch: (): Attempt => ({ status: null, error: "The signing secret cannot be read." }),
      }).pipe(
        Effect.flatMap((secret) =>
          sendWebhook({
            url: claimed.url,
            secret,
            deliveryId: claimed.id,
            payload: claimed.payload,
            reach,
          }),
        ),
        Effect.catch(Effect.succeed),
        Effect.timeoutOrElse({
          duration: ATTEMPT_TIMEOUT,
          orElse: () =>
            Effect.succeed<Attempt>({ status: null, error: "The receiver took too long." }),
        }),
      );

    /** Stops at a failure: what else waits for that receiver would likely fail too. */
    const deliverDue = Effect.fn("WebhookService.deliverDue")(function* (webhookId: string) {
      for (let sent = 0; sent < MAX_DELIVERIES_IN_A_ROW; sent++) {
        const claimed = yield* claimNext(webhookId);
        if (!claimed) return;
        const result = yield* attempt(claimed);
        yield* settle(claimed, result, RETRY_SECONDS[claimed.attemptCount - 1]);
        if (result.error !== null) return;
      }
    });

    /** What a round is still sending to. Others leave it alone and serve the rest meanwhile. */
    const busy = new Set<string>();
    const deliverAlone = (webhookId: string) =>
      Effect.suspend(() => {
        if (busy.has(webhookId)) return Effect.void;
        busy.add(webhookId);
        return deliverDue(webhookId).pipe(
          Effect.ensuring(Effect.sync(() => busy.delete(webhookId))),
        );
      });

    return WebhookService.of({
      list: Effect.fn("WebhookService.list")(function* (caller, orgId) {
        const scope = yield* resolveScope(caller, orgId);
        const rows = yield* db.run("list-webhooks", (tx) =>
          tx
            .select()
            .from(webhooks)
            .where(within(webhooks.orgId, scope))
            .orderBy(desc(webhooks.createdAt), desc(webhooks.id)),
        );
        return rows.map(toWebhook);
      }),

      create: Effect.fn("WebhookService.create")(function* (caller, input) {
        const { orgId, name, url, enabled = true } = input;
        yield* orgId === null ? requireSuperadmin(caller) : requireOrg(caller, orgId);
        yield* requireUrl(url);
        const events = [...new Set(input.events)];
        return yield* transaction("create-webhook", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const id = NodeCrypto.randomUUID();
          const secret = `whsec_${NodeCrypto.randomBytes(32).toString("base64url")}`;
          // Before it exists, or it would be sent this while its receiver lacks the secret.
          await audit(
            tx,
            caller,
            "created",
            { id, orgId },
            {
              name,
              host: hostOf(url),
              events,
              enabled,
            },
          );
          const [created] = await tx
            .insert(webhooks)
            .values({
              id,
              orgId,
              name,
              url,
              secretEncrypted: encryptSecret(
                authSecret,
                webhookSecretUse(id),
                Redacted.make(secret),
              ),
              events,
              enabled,
              createdByUserId: caller.principal.userId,
            })
            .returning();
          return { webhook: toWebhook(created!), secret };
        });
      }),

      update: Effect.fn("WebhookService.update")(function* (caller, webhookId, input) {
        yield* requireUrl(input.url);
        const fields = Object.entries(input).filter(([, value]) => value !== undefined);
        if (fields.length === 0) return yield* invalid("There is nothing to change.");
        return yield* transaction("update-webhook", async (tx) => {
          const locked = await lockWebhook(tx, caller, webhookId);
          if (isRefusal(locked)) return locked;
          const [updated] = await tx
            .update(webhooks)
            .set({
              ...(Object.fromEntries(fields) as CabriCodeWebhookUpdateInput),
              updatedAt: sql`now()`,
            })
            .where(eq(webhooks.id, webhookId))
            .returning();
          const { name, events, enabled, url } = updated!;
          await audit(tx, caller, "updated", updated!, {
            changed: fields.map(([field]) => field),
            name,
            host: hostOf(url),
            events,
            enabled,
          });
          return toWebhook(updated!);
        });
      }),

      delete: Effect.fn("WebhookService.delete")(function* (caller, webhookId) {
        yield* transaction("delete-webhook", async (tx) => {
          const found = await findManaged(tx, caller, webhookId);
          if (isRefusal(found)) return found;
          const current = await lockHolder(tx, caller, found.orgId);
          if (isRefusal(current)) return current;
          const [deleted] = await tx
            .delete(webhooks)
            .where(eq(webhooks.id, webhookId))
            .returning({ name: webhooks.name, url: webhooks.url });
          if (!deleted) return notFound("Webhook");
          const { name, url } = deleted;
          await audit(tx, caller, "deleted", found, { name, host: hostOf(url) });
          return undefined;
        });
      }),

      test: Effect.fn("WebhookService.test")(function* (caller, webhookId) {
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const claimed = yield* transaction("test-webhook", async (tx) => {
          const locked = await lockWebhook(tx, caller, webhookId);
          if (isRefusal(locked)) return locked;
          const { url, secretEncrypted, orgId, name } = locked;
          const [delivery] = await tx
            .insert(webhookDeliveries)
            .values({
              webhookId,
              eventAction: "webhook.test",
              payload: {
                id: null,
                action: "webhook.test",
                orgId,
                actorUserId: caller.principal.userId,
                actorEmail: caller.principal.email,
                targetType: "webhook",
                targetId: webhookId,
                ipAddress: null,
                userAgent: null,
                metadata: { name },
                createdAt,
              },
              status: "pending",
              attemptCount: 1,
              // Keeps the worker away while it is sent below.
              nextAttemptAt: LEASE,
            })
            .returning();
          await audit(tx, caller, "tested", locked, { name, deliveryId: delivery!.id });
          const { id, payload, attemptCount } = delivery!;
          return { id, webhookId, payload, attemptCount, url, secretEncrypted };
        });
        const { status, error } = yield* attempt(claimed).pipe(
          Effect.tap((result) => settle(claimed, result, undefined)),
        );
        return { ok: error === null, statusCode: status, error, deliveryId: claimed.id };
      }),

      listDeliveries: Effect.fn("WebhookService.listDeliveries")(function* (
        caller,
        webhookId,
        { limit = DEFAULT_PAGE_SIZE, cursor },
      ) {
        yield* transaction("find-webhook", (tx) => findManaged(tx, caller, webhookId));
        const after = cursor === undefined ? undefined : yield* decodeCursor(InstantCursor, cursor);
        const rows = yield* db.run("list-webhook-deliveries", (tx) =>
          tx
            .select()
            .from(webhookDeliveries)
            .where(
              and(
                eq(webhookDeliveries.webhookId, webhookId),
                after &&
                  sql`(${webhookDeliveries.createdAt}, ${webhookDeliveries.id}) < (${after.at}::timestamptz, ${after.id}::uuid)`,
              ),
            )
            .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
            .limit(limit + 1),
        );
        const items = rows.slice(0, limit).map(toDelivery);
        const last = items.at(-1);
        return {
          items,
          nextCursor:
            rows.length > limit && last
              ? encodeDeliveryCursor({ v: 1, at: last.createdAt, id: last.id })
              : null,
        };
      }),

      replayDelivery: Effect.fn("WebhookService.replayDelivery")(function* (
        caller,
        { webhookId, deliveryId },
      ) {
        return yield* transaction("replay-webhook-delivery", async (tx) => {
          const locked = await lockWebhook(tx, caller, webhookId);
          if (isRefusal(locked)) return locked;
          const ofWebhook = and(
            eq(webhookDeliveries.id, deliveryId),
            eq(webhookDeliveries.webhookId, webhookId),
          );
          const [found] = isUuid(deliveryId)
            ? await tx.select({ id: webhookDeliveries.id }).from(webhookDeliveries).where(ofWebhook)
            : [];
          if (!found) return notFound("Delivery");
          if (!locked.enabled) return conflict("Turn the webhook on before you replay to it.");
          const [replayed] = await tx
            .update(webhookDeliveries)
            .set({
              status: "pending",
              attemptCount: 0,
              nextAttemptAt: sql`now()`,
              deliveredAt: null,
              responseStatus: null,
              lastError: null,
            })
            .where(ofWebhook)
            .returning();
          await audit(tx, caller, "delivery_replayed", locked, { deliveryId });
          return replayed ? toDelivery(replayed) : notFound("Delivery");
        });
      }),

      deliverPending: Effect.gen(function* () {
        const due = yield* db.run("find-due-webhooks", (tx) =>
          tx
            .selectDistinct({ id: webhookDeliveries.webhookId })
            .from(webhookDeliveries)
            .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
            .leftJoin(organization, eq(organization.id, webhooks.orgId))
            .where(isDue),
        );
        yield* Effect.forEach(due, ({ id }) => deliverAlone(id), {
          concurrency: MAX_WEBHOOKS_AT_ONCE,
          discard: true,
        });
      }).pipe(Effect.withSpan("WebhookService.deliverPending")),
    });
  }),
);
