import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type {
  WorktreeLayoutCommand,
  WorktreeLayoutCommandKind,
} from "@t3tools/contracts/workspaceFolders";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../../state/filesystem";
import { useManagedPolicy } from "../../state/managedPolicy";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { WORKTREE_LAYOUT_COMMAND_LABELS } from "../WorktreeLayoutApprovalDialogHost";
import { SettingsInset } from "./SettingsInset";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";
import { SettingsSection } from "./settingsLayout";

const COMMAND_TITLES: Record<WorktreeLayoutCommandKind, string> = {
  create: msg("Create command"),
  remove: msg("Remove command"),
};

/** The `worktreeLayout` commands each checkout's `t3.json` declares, and whether they may run. */
export function ProjectWorktreeLayoutSettings({
  members,
}: {
  members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const checkouts = members.filter((member) => !member.isScratch);
  return checkouts.map((member) => (
    <CheckoutWorktreeLayout
      key={member.physicalProjectKey}
      member={member}
      showCheckout={checkouts.length > 1}
    />
  ));
}

function CheckoutWorktreeLayout({
  member,
  showCheckout,
}: {
  member: SidebarProjectGroupMember;
  showCheckout: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = member.environmentId;
  const { environments } = useEnvironments();
  const isConnected =
    environments.find((entry) => entry.environmentId === environmentId)?.connection.phase ===
    "connected";
  const access = useFilesystemReadAccess(environmentId);
  const canApprove = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const policyDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "worktreeLayoutCommands",
    m,
  );
  const query = useEnvironmentQuery(
    access.canReadFiles
      ? filesystemEnvironment.layoutCommands({ environmentId, input: { projectId: member.id } })
      : null,
  );
  const approve = useAtomCommand(filesystemEnvironment.approveLayoutCommands, {
    reportFailure: false,
  });
  const [savingKind, setSavingKind] = useState<WorktreeLayoutCommandKind | null>(null);
  const commands = query.data?.commands ?? [];
  // A failed first read is not a project without commands.
  if (query.data === null && query.error !== null) {
    return (
      <SettingsSection id="project-worktree-layout" title={gt`Worktree layout`}>
        <div className="py-3">
          <SettingsNote
            tone="danger"
            title={gt`Could not load the worktree layout commands`}
            action={
              <Button size="sm" variant="outline" onClick={query.refresh}>
                <T>Try again</T>
              </Button>
            }
          >
            {query.error}
          </SettingsNote>
        </div>
      </SettingsSection>
    );
  }
  // Most projects declare none, and then there is nothing to show.
  if (commands.length === 0) return null;

  // Approving sends the text on screen, so a file that changed since is not approved unseen.
  const save = async (command: WorktreeLayoutCommand, approved: boolean) => {
    setSavingKind(command.kind);
    const result = await approve({
      environmentId,
      input: {
        projectId: member.id,
        approvals: [{ kind: command.kind, command: approved ? command.command : null }],
      },
    });
    setSavingKind(null);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: approved ? gt`Could not approve the command` : gt`Could not revoke the approval`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
    query.refresh();
  };

  return (
    <SettingsSection
      id="project-worktree-layout"
      title={gt`Worktree layout`}
      description={
        <>
          {policyDenial ?? (
            <T>
              This project's t3.json sets up its worktrees with its own commands. They run on this
              machine with your permissions, only once approved, and need approval again when their
              text changes.
            </T>
          )}
          {showCheckout ? (
            <span className="mt-1 block [overflow-wrap:anywhere]">
              {member.environmentLabel ?? gt`Environment`},{" "}
              <span dir="ltr">{member.workspaceRoot}</span>
            </span>
          ) : null}
        </>
      }
    >
      {commands.map((command) => (
        <SettingsItem
          key={command.kind}
          name={m(COMMAND_TITLES[command.kind])}
          status={
            policyDenial !== undefined
              ? { tone: "muted", label: <T context="commands turned off by a policy">Off</T> }
              : command.approved
                ? { tone: "success", label: <T>Approved</T> }
                : { tone: "warning", label: <T>Needs approval</T> }
          }
          detail={m(WORKTREE_LAYOUT_COMMAND_LABELS[command.kind])}
          actions={
            <Button
              size="sm"
              variant={command.approved ? "ghost" : "outline"}
              disabled={
                !canApprove ||
                !isConnected ||
                savingKind !== null ||
                query.isPending ||
                (!command.approved && policyDenial !== undefined)
              }
              aria-label={
                command.approved
                  ? gt`Revoke approval of the ${{ kind: command.kind }} command`
                  : gt`Approve the ${{ kind: command.kind }} command`
              }
              onClick={() => void save(command, !command.approved)}
            >
              {command.approved ? <T>Revoke</T> : <T>Approve</T>}
            </Button>
          }
        >
          <SettingsInset>
            <pre dir="ltr" className="font-mono text-xs whitespace-pre-wrap wrap-anywhere">
              {command.command}
            </pre>
          </SettingsInset>
        </SettingsItem>
      ))}
      {!canApprove || query.error ? (
        <div className="space-y-2 py-3">
          {canApprove ? null : (
            <SettingsNote>
              <T>
                This connection cannot approve commands. Use a client that can use the terminal.
              </T>
            </SettingsNote>
          )}
          {query.error ? <SettingsNote tone="warning">{query.error}</SettingsNote> : null}
        </div>
      ) : null}
    </SettingsSection>
  );
}
