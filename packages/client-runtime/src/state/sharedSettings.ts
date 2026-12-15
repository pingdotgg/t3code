import type {
  CodexMcpToolApproval,
  EnvironmentId,
  ProjectId,
  ServerSettings,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

export const T3_TOOLS_TITLE = msg("T3 Code tools");
export const alwaysAllowedCount = (count: number) => msg`${{ count }} always allowed`;

export function projectToolApprovals(
  targets: readonly {
    readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
    readonly projectId: ProjectId | null;
    readonly settings: ServerSettings;
  }[],
) {
  return targets.flatMap(({ environment, projectId, settings }) =>
    settings.codexMcpToolApprovals
      .filter((approval) => projectId === null || approval.projectId === projectId)
      .map((approval) => ({
        approval,
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        provider:
          settings.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === "codex" ? "Codex" : approval.instanceId),
      })),
  );
}

// Only revoke grants the user could see, even if another device saves one during the reset.
export function revokeToolApprovalWrites(
  entries: readonly {
    readonly environmentId: EnvironmentId;
    readonly approval: CodexMcpToolApproval;
  }[],
) {
  const byEnvironment = new Map<EnvironmentId, CodexMcpToolApproval[]>();
  for (const { environmentId, approval } of entries) {
    const approvals = byEnvironment.get(environmentId) ?? [];
    approvals.push(approval);
    byEnvironment.set(environmentId, approvals);
  }
  return Array.from(byEnvironment, ([environmentId, approvals]) => ({
    environmentId,
    patch: { revokeCodexMcpToolApprovals: approvals },
  }));
}
