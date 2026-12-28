import type {
  CabriCodeIssueScopeCreateInput,
  CabriCodeOrgId,
} from "@t3tools/contracts/cabricodeCloud";
import { CabriCodeConflictError, CabriCodeForbiddenError } from "@t3tools/contracts/cabricodeCloud";
import { eq } from "drizzle-orm";

import { type AuditEvent, recordAudit } from "../auth/audit.ts";
import type { CloudDatabase } from "../db.ts";
import { issueScopes } from "../persistence/schema.ts";

/** Null when another scope, of any org, has the key. */
export const insertScope = async (
  tx: CloudDatabase,
  orgId: CabriCodeOrgId,
  { key, name }: CabriCodeIssueScopeCreateInput,
  by: Pick<AuditEvent, "actorUserId" | "headers" | "metadata">,
) => {
  const [created] = await tx
    .insert(issueScopes)
    .values({ orgId, key, name })
    .onConflictDoNothing({ target: issueScopes.key })
    .returning();
  if (!created) return null;
  await recordAudit(tx, {
    ...by,
    orgId,
    action: "issue_scope.created",
    targetType: "issue_scope",
    targetId: key,
  });
  return created;
};

export const keyTaken = (key: string) =>
  new CabriCodeConflictError({ detail: `${key} is already in use.` });

export const scopeArchived = () =>
  new CabriCodeForbiddenError({ detail: "This scope is archived." });

/**
 * The scope as it is now, unchanged until the transaction ends. Take this before any issue: whoever
 * changes the workflow holds the scope and then waits for its issues.
 */
export const lockWritableScope = async (tx: CloudDatabase, scopeId: string) => {
  const [scope] = await tx
    .select()
    .from(issueScopes)
    .where(eq(issueScopes.id, scopeId))
    .for("key share");
  if (!scope || scope.archivedAt !== null) throw scopeArchived();
  return scope;
};
