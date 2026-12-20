import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { useThreadTerminalActions } from "../terminal/useThreadTerminalActions";
import { useClientSettings } from "../../hooks/useSettings";
import { useRightPanelStore } from "../../rightPanelStore";
import { OpenInPicker } from "./OpenInPicker";
import type { ComponentProps, ReactNode } from "react";
import type {
  EnvironmentId,
  ThreadId,
  ThreadWorkspaceRevision,
  WorkspaceExecutionResource,
} from "@t3tools/contracts";
import { FolderGit2Icon } from "lucide-react";
import { BranchToolbarBranchSelector } from "../BranchToolbarBranchSelector";
import GitActionsControl from "../GitActionsControl";
import { ProjectLabel } from "../ProjectLabel";
import { BranchIssuesPanel } from "./BranchIssuesPanel";
import { resolveThreadDetailsVisibility } from "./threadDetailsItems";

export function RepositorySummary({
  name,
  path,
  git,
  editor,
  branch,
  showIcon = true,
}: {
  name: string;
  path: string;
  git: ComponentProps<typeof GitActionsControl> | null;
  editor: ReactNode;
  branch: ReactNode;
  showIcon?: boolean;
}) {
  return (
    <section
      aria-label={name}
      className="min-w-0 border-border/60 not-first:mt-2 not-first:border-t not-first:pt-2"
    >
      <div className="flex min-h-8 items-center gap-2.5 ps-2.5 pe-1">
        {showIcon ? (
          <FolderGit2Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <span aria-hidden="true" className="size-4 shrink-0" />
        )}
        <Tooltip>
          <TooltipTrigger
            render={<span className="min-w-0 flex-1 truncate text-sm font-semibold" />}
          >
            <ProjectLabel name={name} />
          </TooltipTrigger>
          <TooltipPopup>
            <span data-privacy="project">{path}</span>
          </TooltipPopup>
        </Tooltip>
        {git?.showChanges ? <GitActionsControl {...git} inlinePart="changes" /> : null}
        {editor}
      </div>
      <div className="flex min-w-0 items-start empty:hidden">
        {branch ? <div className="min-w-0 flex-1">{branch}</div> : null}
        {git?.showActions ? (
          <div className="ms-auto flex max-w-[48%] shrink-0 items-center self-start py-1 pe-1 empty:hidden">
            <GitActionsControl {...git} inlinePart="actions" />
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function RepositoryDetails({
  environmentId,
  threadId,
  workspace,
  resource,
  openInOptions,
  showOpenInPicker,
  showBranch = true,
  showActions = true,
  showChanges = true,
  onOpenChanges,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  workspace: ThreadWorkspaceRevision;
  resource: WorkspaceExecutionResource;
  openInOptions: Pick<
    ComponentProps<typeof OpenInPicker>,
    "keybindings" | "availableEditors" | "enableShortcut"
  >;
  showOpenInPicker: boolean;
  showBranch?: boolean;
  showActions?: boolean;
  showChanges?: boolean;
  onOpenChanges: () => void;
}) {
  const showTerminalButton = useClientSettings((settings) => settings.showRepositoryTerminalButton);
  const showIcon = useClientSettings((settings) => settings.showRepositoryIcons);
  const showIssues = useClientSettings(
    (settings) =>
      resolveThreadDetailsVisibility(settings).issues &&
      settings.branchIssuesPlacement === "inline",
  );
  const terminals = useThreadTerminalActions({ environmentId, threadId });
  const target = { threadId, workspaceRevisionId: workspace.id, resourceId: resource.id };
  const name =
    workspace.bindings
      .filter((binding) => binding.resourceId === resource.id)
      .map((binding) => binding.alias)
      .join(" / ") || resource.name;
  return (
    <>
      <RepositorySummary
        name={name}
        path={resource.checkoutRoot}
        showIcon={showIcon}
        git={{
          name: resource.name,
          gitCwd: resource.checkoutRoot,
          activeThreadRef: { environmentId, threadId },
          repositoryTarget: target,
          showActions,
          showChanges,
          onOpenChanges,
        }}
        editor={
          showOpenInPicker || showTerminalButton ? (
            <OpenInPicker
              {...openInOptions}
              environmentId={environmentId}
              openInCwd={resource.checkoutRoot}
              displayMode="panel"
              overflow
              canOpenTerminal={terminals.canWrite()}
              onOpenTerminal={
                showTerminalButton
                  ? () => {
                      const launched = terminals.launchTerminal({
                        location: {
                          cwd: resource.checkoutRoot,
                          worktreePath:
                            resource.ownership === "managed" ? resource.checkoutRoot : null,
                        },
                        place: (terminalId) =>
                          useRightPanelStore
                            .getState()
                            .openTerminal({ environmentId, threadId }, terminalId),
                      });
                      if (launched) void launched.result;
                    }
                  : undefined
              }
            />
          ) : null
        }
        branch={
          showBranch ? (
            <BranchToolbarBranchSelector
              repository={{ target, cwd: resource.checkoutRoot }}
              environmentId={environmentId}
              threadId={threadId}
              displayMode="panel"
              envLocked
              effectiveEnvModeOverride="worktree"
              startFromOrigin={false}
              onStartFromOriginChange={() => {}}
            />
          ) : null
        }
      />
      {showIssues ? (
        <BranchIssuesPanel environmentId={environmentId} cwd={resource.checkoutRoot} />
      ) : null}
    </>
  );
}
