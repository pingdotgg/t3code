import type { CabriCodeOrgSettings } from "@t3tools/contracts/cabricodeAdmin";
import { CABRICODE_DEFAULT_GUEST_POLICY } from "@t3tools/contracts/cabricodeCloud";
import { eq, sql } from "drizzle-orm";

import type { CloudDatabase } from "../db.ts";
import { orgSettings } from "../persistence/schema.ts";

export const API_KEYS_DISABLED = "Personal API keys are disabled for this organization.";

const DEFAULTS: CabriCodeOrgSettings = {
  allowPublicShareLinks: true,
  maxShareLinkDays: null,
  defaultGrantMaxHours: null,
  allowMemberApiKeys: true,
  usageReportingEnabled: false,
  mcpPolicyMode: "unrestricted",
  ...CABRICODE_DEFAULT_GUEST_POLICY,
  requireMfaForPasswordUsers: false,
  sessionMaxAgeDays: null,
  enforceSandboxOnlySharing: false,
  updatedAt: null,
};

/**
 * One change at a time to what an org set and to its themes. Take it first: the org's own row is
 * locked for much that has nothing to do with settings, so that one is only shared.
 */
export const lockOrgSettings = (tx: CloudDatabase, orgId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${orgId}, 6))`);

export const loadOrgSettings = async (
  db: CloudDatabase,
  orgId: string,
): Promise<CabriCodeOrgSettings> => {
  const [row] = await db
    .select({
      allowPublicShareLinks: orgSettings.allowPublicShareLinks,
      maxShareLinkDays: orgSettings.maxShareLinkDays,
      defaultGrantMaxHours: orgSettings.defaultGrantMaxHours,
      allowMemberApiKeys: orgSettings.allowMemberApiKeys,
      usageReportingEnabled: orgSettings.usageReportingEnabled,
      mcpPolicyMode: orgSettings.mcpPolicyMode,
      allowGuestLinks: orgSettings.allowGuestLinks,
      maxGuestLinksPerEnv: orgSettings.maxGuestLinksPerEnv,
      maxGuestLinkHours: orgSettings.maxGuestLinkHours,
      maxGuestPermission: orgSettings.maxGuestPermission,
      requireMfaForPasswordUsers: orgSettings.requireMfaForPasswordUsers,
      sessionMaxAgeDays: orgSettings.sessionMaxAgeDays,
      enforceSandboxOnlySharing: orgSettings.enforceSandboxOnlySharing,
      updatedAt: orgSettings.updatedAt,
    })
    .from(orgSettings)
    .where(eq(orgSettings.orgId, orgId));
  return row ? { ...row, updatedAt: row.updatedAt.toISOString() } : DEFAULTS;
};
