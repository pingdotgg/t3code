import {
  AuthAccessWriteScope,
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  COMPANY_ADMIN_SCOPES,
  COMPANY_MEMBER_SCOPES,
  companyMemberIdFromSubject,
  companyMemberSubject,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_TEAM_MACHINE_QUOTA,
  TEAM_MACHINE_PROXY_PREFIX,
  type TeamMachineAccessGrant,
  type TeamMachineAccessLevel,
  type TeamMachineResourceQuota,
} from "@t3tools/contracts/teamMesh";

export interface SessionIdentity {
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

const UNLIMITED_OWNER_QUOTA: TeamMachineResourceQuota = {
  maxConcurrentThreads: null,
  maxRuntimeMode: null,
  allowTerminal: true,
  allowedProjectIds: null,
  allowedProviders: null,
  dailyTokenBudget: null,
  allowBringOwnSubscription: true,
};

/** Whether a session belongs to the machine owner (not a company member). */
export function isOwnerSession(session: SessionIdentity): boolean {
  return companyMemberIdFromSubject(session.subject) === null;
}

/** Whether a session is a company admin (owner, or member holding `access:write`). */
export function isAdminSession(session: SessionIdentity): boolean {
  return isOwnerSession(session) || session.scopes.includes(AuthAccessWriteScope);
}

/**
 * Resolves a session's effective access level and resource quota on a specific machine.
 * Precedence: owner > explicit `member:<id>` grant > `role:admin`/`role:member` > `everyone` > default.
 */
export function resolveEffectiveMachineAccess(input: {
  readonly session: SessionIdentity;
  readonly environmentId: EnvironmentId;
  readonly homeEnvironmentId: EnvironmentId;
  readonly grants: ReadonlyArray<TeamMachineAccessGrant>;
  readonly machineOwnerMemberId?: string | null;
}): {
  readonly accessLevel: TeamMachineAccessLevel;
  readonly quota: TeamMachineResourceQuota;
} {
  const memberId = companyMemberIdFromSubject(input.session.subject);
  if (memberId === null) {
    return { accessLevel: "admin", quota: UNLIMITED_OWNER_QUOTA };
  }
  // A teammate who contributed their own computer always keeps admin access on it.
  if (input.machineOwnerMemberId === memberId) {
    return { accessLevel: "admin", quota: UNLIMITED_OWNER_QUOTA };
  }
  const machineGrants = input.grants.filter((grant) => grant.environmentId === input.environmentId);
  const bySubject = (subject: string) => machineGrants.find((grant) => grant.subject === subject);

  const admin = input.session.scopes.includes(AuthAccessWriteScope);
  const direct = bySubject(companyMemberSubject(memberId));
  if (direct !== undefined) {
    return { accessLevel: direct.accessLevel, quota: direct.quota };
  }
  const roleGrant = bySubject(admin ? "role:admin" : "role:member");
  if (roleGrant !== undefined) {
    return { accessLevel: roleGrant.accessLevel, quota: roleGrant.quota };
  }
  const everyoneGrant = bySubject("everyone");
  if (everyoneGrant !== undefined) {
    return { accessLevel: everyoneGrant.accessLevel, quota: everyoneGrant.quota };
  }
  if (admin) {
    return { accessLevel: "admin", quota: UNLIMITED_OWNER_QUOTA };
  }
  if (input.environmentId === input.homeEnvironmentId) {
    return { accessLevel: "operate", quota: DEFAULT_TEAM_MACHINE_QUOTA };
  }
  return { accessLevel: "none", quota: DEFAULT_TEAM_MACHINE_QUOTA };
}

/** Maps a machine access level + quota to the exact narrowed scopes minted for that machine. */
export function scopesForMachineAccess(
  accessLevel: TeamMachineAccessLevel,
  quota: TeamMachineResourceQuota,
): ReadonlyArray<AuthEnvironmentScope> {
  switch (accessLevel) {
    case "none":
      return [];
    case "spectate":
      return [AuthOrchestrationReadScope, AuthFilesystemReadScope];
    case "collaborate":
    case "operate":
      return quota.allowTerminal
        ? COMPANY_MEMBER_SCOPES
        : COMPANY_MEMBER_SCOPES.filter(
            (scope) => scope !== AuthTerminalOperateScope && scope !== AuthTerminalReadScope,
          );
    case "admin":
      return COMPANY_ADMIN_SCOPES;
  }
}

const VALID_ENV_ID = /^[A-Za-z0-9._-]{1,128}$/u;

/** Parses `/api/t4/proxy/<environmentId>/<rest>` safely without path traversal. */
export function parseMachineProxyPath(pathname: string): {
  readonly environmentId: EnvironmentId;
  readonly upstreamPath: string;
  readonly proxyPrefix: string;
} | null {
  const prefix = `${TEAM_MACHINE_PROXY_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const remainder = pathname.slice(prefix.length);
  const slashIndex = remainder.indexOf("/");
  const rawEnvId = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  if (!VALID_ENV_ID.test(rawEnvId) || rawEnvId === "." || rawEnvId === "..") {
    return null;
  }
  const upstreamPath = slashIndex === -1 ? "/" : remainder.slice(slashIndex) || "/";
  return {
    environmentId: rawEnvId as EnvironmentId,
    upstreamPath,
    proxyPrefix: `${TEAM_MACHINE_PROXY_PREFIX}/${rawEnvId}`,
  };
}
