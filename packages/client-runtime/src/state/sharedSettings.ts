import {
  ProviderDriverKind,
  type T3McpToolApproval,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { ProjectGroup } from "./projectGrouping.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

export const T3_TOOLS_TITLE = msg("T3 Code tools");
export const alwaysAllowedCount = (count: number) => msg`${{ count }} always allowed`;

export function toolApprovalProviderLabel(
  settings: ServerSettings | null,
  approval: T3McpToolApproval,
) {
  const { instanceId, driver = "codex" } = approval;
  const provider = driver === "codex" ? "Codex" : driver === "antigravity" ? "Antigravity" : driver;
  const name = settings?.providerInstances[instanceId]?.displayName ?? instanceId;
  return name === driver || name === provider ? provider : `${name} (${provider})`;
}

export function projectToolApprovals(
  targets: readonly {
    readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly projectId: ProjectId | null;
    readonly settings: ServerSettings;
  }[],
  groups: readonly ProjectGroup[],
) {
  return targets.flatMap(({ environment, projectId, settings }) =>
    settings.codexMcpToolApprovals
      .filter((approval) => projectId === null || approval.projectId === projectId)
      .map((approval) => {
        const group = groups.find(({ members }) =>
          members.some(
            ({ project }) =>
              project.environmentId === environment.environmentId &&
              project.id === approval.projectId,
          ),
        );
        const local = group?.members.filter(
          ({ project }) => project.environmentId === environment.environmentId,
        );
        const checkout =
          local && local.length > 1
            ? local.find(({ project }) => project.id === approval.projectId)?.project.workspaceRoot
            : group?.label;
        const provider = toolApprovalProviderLabel(settings, approval);
        return {
          approval,
          environmentId: environment.environmentId,
          detail: [checkout ?? approval.projectId, provider, environment.label].join(" · "),
        };
      }),
  );
}

export function revokeToolApprovalsPatch(approvals: readonly T3McpToolApproval[]) {
  // Older servers stored Codex grants without a driver. Omitting it on revoke matches any driver.
  return {
    revokeCodexMcpToolApprovals: approvals.map((approval) =>
      approval.driver === undefined
        ? { ...approval, driver: ProviderDriverKind.make("codex") }
        : approval,
    ),
  };
}

// Only revoke grants the user could see, even if another device saves one during the reset.
export function revokeToolApprovalWrites(
  entries: readonly {
    readonly environmentId: EnvironmentId;
    readonly approval: T3McpToolApproval;
  }[],
) {
  const byEnvironment = new Map<EnvironmentId, T3McpToolApproval[]>();
  for (const { environmentId, approval } of entries) {
    const approvals = byEnvironment.get(environmentId) ?? [];
    approvals.push(approval);
    byEnvironment.set(environmentId, approvals);
  }
  return Array.from(byEnvironment, ([environmentId, approvals]) => ({
    environmentId,
    patch: revokeToolApprovalsPatch(approvals),
  }));
}
