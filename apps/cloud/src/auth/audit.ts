// oxlint-disable effecttsgo/node-builtin-import -- hashes inside Better Auth callbacks, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type { CabriCodeAuditLog } from "@t3tools/contracts/cabricodeAdmin";
import { lt, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import type { CloudDatabase } from "../db.ts";
import { auditLogs } from "../persistence/schema.ts";

/** Set by the server entry point from the socket or trusted proxy, never from the client. */
export const CLIENT_IP_HEADER = "x-cabricode-client-ip";

export interface AuditEvent {
  readonly action: string;
  readonly orgId?: string | null;
  readonly actorUserId?: string | null;
  readonly targetType?: string;
  readonly targetId?: string;
  /** Never secrets or tokens. */
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly headers?: { readonly get: (name: string) => string | null } | null | undefined;
}

/**
 * Names an invitation in the log. Its id lets whoever holds it sign up as the invitee, and more
 * people read the log than may invite owners.
 */
export const invitationRef = (id: string) =>
  `sha256:${NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 16)}`;

export type AuditHeaders = AuditEvent["headers"];

/** Of the request being served, for the address and user agent of an entry. */
export const requestHeaders = HttpServerRequest.HttpServerRequest.pipe(
  Effect.map(({ headers }): AuditHeaders => ({ get: (name) => headers[name] ?? null })),
);

/** What sending an event leads to. A webhook for everything would otherwise answer its own test. */
const ABOUT_DELIVERIES = new Set(["webhook.tested", "webhook.delivery_replayed"]);

/** Every filter an action passes: `*`, the action itself, and each kind it belongs to. */
const filtersFor = (action: string) => {
  const parts = action.split(".");
  return ["*", action, ...parts.slice(1).map((_, end) => `${parts.slice(0, end + 1).join(".")}.*`)];
};

/** What a webhook receives: an entry of the audit log, as `CabriCodeAuditLog` has it. */
type WebhookPayload = Omit<CabriCodeAuditLog, "actorEmail" | "orgId" | "metadata"> & {
  readonly orgId: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
};

const queueDeliveries = async (db: CloudDatabase, entry: WebhookPayload) => {
  const filters = sql.join(
    filtersFor(entry.action).map((filter) => sql`${filter}`),
    sql`, `,
  );
  // `key share` skips a webhook that is being deleted, instead of failing the caller's change.
  await db.execute(sql`
    insert into cabricode_webhook_deliveries (webhook_id, audit_log_id, event_action, payload_json, status)
    select webhook.id, ${entry.id}::uuid, ${entry.action},
      ${JSON.stringify(entry)}::jsonb || jsonb_build_object(
        'actorEmail', (select email from "user" where id = ${entry.actorUserId}::text)
      ),
      'pending'
    from cabricode_webhooks webhook
    left join organization on organization.id = webhook.org_id
    where webhook.enabled
      and (webhook.org_id is null or webhook.org_id = ${entry.orgId}::text)
      and organization.suspended_at is null
      and webhook.events_json ?| array[${filters}]
    for key share of webhook`);
};

/** Also queues the entry for the webhooks that asked for it, in the caller's transaction. */
export const recordAudit = async (db: CloudDatabase, event: AuditEvent): Promise<void> => {
  const entry = {
    action: event.action,
    orgId: event.orgId ?? null,
    actorUserId: event.actorUserId ?? null,
    targetType: event.targetType ?? null,
    targetId: event.targetId ?? null,
    ipAddress: event.headers?.get(CLIENT_IP_HEADER) ?? null,
    userAgent: event.headers?.get("user-agent")?.slice(0, 512) ?? null,
    metadata: event.metadata ?? {},
  };
  const [stored] = await db
    .insert(auditLogs)
    .values(entry)
    .returning({ id: auditLogs.id, createdAt: auditLogs.createdAt });
  if (ABOUT_DELIVERIES.has(event.action)) return;
  await queueDeliveries(db, {
    id: stored!.id,
    ...entry,
    createdAt: stored!.createdAt.toISOString(),
  });
};

export const pruneAuditLogs = async (db: CloudDatabase, retentionDays: number): Promise<void> => {
  await db
    .delete(auditLogs)
    .where(lt(auditLogs.createdAt, sql`now() - make_interval(days => ${retentionDays}::int)`));
};
