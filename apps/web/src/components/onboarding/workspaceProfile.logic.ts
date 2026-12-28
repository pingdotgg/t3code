import type { TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import type { TruSphereProfileClaims } from "@t3tools/contracts/trusphere";
import type { WorkspaceProfile } from "@t3tools/contracts/workspaceProfile";
import { msg } from "gt-react";

import { isRelayAdminRole } from "../comms/comms.logic";

export const WORKSPACE_PROFILE_ORDER = [
  "engineer",
  "employee",
  "bot_builder",
  "org_admin",
  "compliance_officer",
] as const satisfies ReadonlyArray<WorkspaceProfile>;

export const WORKSPACE_PROFILE_LABELS = {
  engineer: msg({ context: "workspace focus" })`Engineer`,
  employee: msg({ context: "workspace focus" })`Employee`,
  bot_builder: msg({ context: "workspace focus" })`Bot builder`,
  org_admin: msg({ context: "workspace focus" })`Org admin`,
  compliance_officer: msg({ context: "workspace focus" })`Compliance officer`,
} as const satisfies Record<WorkspaceProfile, unknown>;

export const WORKSPACE_PROFILE_DESCRIPTIONS = {
  engineer: msg`Coding agents, projects and pull requests first.`,
  employee: msg`Channels, direct messages and your org's team bots first.`,
  bot_builder: msg`Build, host and watch bots first.`,
  org_admin: msg`People, invites and team bot approvals first.`,
  compliance_officer: msg`Legal holds, eDiscovery and the audit log first, after step-up.`,
} as const satisfies Record<WorkspaceProfile, unknown>;

type Landing = "/" | "/messaging/chat" | "/messaging/people" | "/messaging/compliance" | "/bots";

/**
 * What each focus opens on and suggests. A focus only orders things: every section the person
 * may reach stays in the switcher, whatever they pick.
 */
export const WORKSPACE_PROFILE_PLANS = {
  engineer: { landing: "/", suggests: "agents" },
  employee: { landing: "/messaging/chat", suggests: "org-bots" },
  bot_builder: { landing: "/bots", suggests: "create-bot" },
  org_admin: { landing: "/messaging/people", suggests: "bot-approvals" },
  compliance_officer: { landing: "/messaging/compliance", suggests: "nothing" },
} as const satisfies Record<
  WorkspaceProfile,
  {
    readonly landing: Landing;
    readonly suggests: "agents" | "org-bots" | "create-bot" | "bot-approvals" | "nothing";
  }
>;

type Availability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: "needs-admin" | "needs-compliance" };

const signedInRole = (status: TeamRelayStatus | null) =>
  status?.state === "connected" ? (status.identity?.orgRole ?? null) : null;

/** Org admin and compliance need the grant on the relay; the rest are open to everyone. */
export function workspaceProfileAvailability(
  profile: WorkspaceProfile,
  status: TeamRelayStatus | null,
): Availability {
  if (profile === "org_admin" && !isRelayAdminRole(signedInRole(status)))
    return { available: false, reason: "needs-admin" };
  if (
    profile === "compliance_officer" &&
    (signedInRole(status) === null || status?.permissions?.complianceOfficer !== true)
  )
    return { available: false, reason: "needs-compliance" };
  return { available: true };
}

const ENGINEERING_DEPARTMENT = /\b(engineer|engineering|it|platform|devops|software|dev)\b/i;

/** The focus to preselect: the strongest grant the relay confirms, then TruSphere's hints. */
export function suggestedWorkspaceProfile(input: {
  readonly status: TeamRelayStatus | null;
  readonly claims: TruSphereProfileClaims | null;
}): WorkspaceProfile {
  const { status, claims } = input;
  if (workspaceProfileAvailability("compliance_officer", status).available)
    return "compliance_officer";
  if (workspaceProfileAvailability("org_admin", status).available) return "org_admin";
  if (claims?.botMaker === true) return "bot_builder";
  if (claims === null || ENGINEERING_DEPARTMENT.test(claims.department ?? "")) return "engineer";
  return "employee";
}

/** Where a focus opens, rechecked against today's grants: a lost grant falls back to Chat. */
export function workspaceProfileLanding(
  profile: WorkspaceProfile,
  status: TeamRelayStatus | null,
): Landing {
  return workspaceProfileAvailability(profile, status).available
    ? WORKSPACE_PROFILE_PLANS[profile].landing
    : "/messaging/chat";
}
