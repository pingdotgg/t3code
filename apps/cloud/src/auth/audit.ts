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
