import type { CabriCodeOrgSettings } from "@t3tools/contracts/cabricodeAdmin";
import { eq } from "drizzle-orm";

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
  updatedAt: null,
};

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
      updatedAt: orgSettings.updatedAt,
    })
    .from(orgSettings)
    .where(eq(orgSettings.orgId, orgId));
  return row ? { ...row, updatedAt: row.updatedAt.toISOString() } : DEFAULTS;
};
