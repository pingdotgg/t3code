import {
  alwaysAllowedCount,
  revokeToolApprovalWrites,
  T3_TOOLS_TITLE,
} from "@t3tools/client-runtime/state/shared-settings";
import {
  AuthSettingsWriteScope,
  codexMcpToolApprovalKey,
  type CodexMcpToolApproval,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

interface RememberedApprovalRow {
  readonly approval: CodexMcpToolApproval;
  readonly environmentId: EnvironmentId;
  readonly detail: string;
}

export function RememberedToolApprovalsSettings() {
  const gt = useGT();
  const m = useMessages();
  const { scope, groups, connectedEnvironments } = useSettingsScope();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";

  const rememberedApprovals: RememberedApprovalRow[] = connectedEnvironments.flatMap((env) => {
    const settings = env.serverConfig?.settings;
    if (!settings) return [];
    return settings.codexMcpToolApprovals
      .filter(
        ({ projectId }) =>
          !projectScoped ||
          scope.members.some(
            (member) => member.environmentId === env.environmentId && member.id === projectId,
          ),
      )
      .map((approval) => {
        const group = groups.find((candidate) =>
          candidate.memberProjects.some(
            (member) =>
              member.environmentId === env.environmentId && member.id === approval.projectId,
          ),
        );
        const localMembers = group?.memberProjects.filter(
          (member) => member.environmentId === env.environmentId,
        );
        const checkout =
          localMembers && localMembers.length > 1
            ? localMembers.find((member) => member.id === approval.projectId)?.workspaceRoot
            : group?.displayName;
        const provider =
          settings.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
        const parts = [checkout ?? approval.projectId, provider];
        if (connectedEnvironments.length > 1) parts.push(env.label);
        return {
          approval,
          environmentId: env.environmentId,
          detail: parts.join(" · "),
        };
      });
  });

  if (rememberedApprovals.length === 0) return null;

  const writableApprovals = rememberedApprovals.filter(({ environmentId }) =>
    readEnvironmentScope(environmentId, AuthSettingsWriteScope),
  );

  return (
    <FoldedSettingsSection
      id="remembered-tool-approvals"
      title={m(T3_TOOLS_TITLE)}
      summary={m(alwaysAllowedCount(rememberedApprovals.length))}
    >
      {rememberedApprovals.map(({ approval, environmentId, detail }) => {
        const canWrite = readEnvironmentScope(environmentId, AuthSettingsWriteScope);
        return (
          <SettingsRow
            key={`${environmentId}:${codexMcpToolApprovalKey(approval)}`}
            title={approval.tool}
            description={detail}
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={!canWrite}
                aria-label={`${gt("Revoke approval for {tool}", { tool: approval.tool })} · ${detail}`}
                onClick={() =>
                  void updateSettings({
                    environmentId,
                    input: { patch: { revokeCodexMcpToolApprovals: [approval] } },
                  })
                }
              >
                <T>Revoke</T>
              </Button>
            }
          />
        );
      })}
      <div className="flex justify-end px-3 py-2 sm:px-4">
        <Button
          variant="ghost"
          size="sm"
          disabled={writableApprovals.length === 0}
          onClick={() => {
            for (const { environmentId, patch } of revokeToolApprovalWrites(writableApprovals)) {
              void updateSettings({ environmentId, input: { patch } });
            }
          }}
        >
          <T>Reset all</T>
        </Button>
      </div>
    </FoldedSettingsSection>
  );
}
