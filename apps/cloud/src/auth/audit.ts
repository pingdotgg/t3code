// oxlint-disable effecttsgo/node-builtin-import -- hashes inside Better Auth callbacks, which run outside Effect.
import * as NodeCrypto from "node:crypto";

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

export const recordAudit = async (db: CloudDatabase, event: AuditEvent): Promise<void> => {
  await db.insert(auditLogs).values({
    action: event.action,
    orgId: event.orgId ?? null,
    actorUserId: event.actorUserId ?? null,
    targetType: event.targetType ?? null,
    targetId: event.targetId ?? null,
    ipAddress: event.headers?.get(CLIENT_IP_HEADER) ?? null,
    userAgent: event.headers?.get("user-agent")?.slice(0, 512) ?? null,
    metadata: event.metadata ?? {},
  });
};

export const pruneAuditLogs = async (db: CloudDatabase, retentionDays: number): Promise<void> => {
  await db
    .delete(auditLogs)
    .where(lt(auditLogs.createdAt, sql`now() - make_interval(days => ${retentionDays}::int)`));
};
