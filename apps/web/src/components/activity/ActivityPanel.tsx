import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { deriveReportedModelSelection } from "@t3tools/client-runtime/state/thread-execution";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ActivityIcon, ShieldIcon } from "lucide-react";

import type { ToolCallDiffTarget } from "../../diffPanelStore";
import {
  derivePendingApprovals,
  findLatestTaskList,
  type PendingApproval,
  workEntryDisplayIndicatesToolFailure,
  type WorkLogEntry,
} from "../../session-logic";
import { useEnvironmentProviders } from "../../state/environments";
import {
  useProject,
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadCheckpointSummaries,
} from "../../state/entities";
import { DiffStatLabel } from "../chat/DiffStatLabel";
import { workEntryDisplayLabel } from "../chat/MessagesTimeline.logic";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { ThreadDetailsTasks } from "../chat/ThreadDetailsTasks";
import { failedToolIconClassName, ToolActivityIconView } from "../chat/TimelineToolActivityIcon";
import { workEntryIconName } from "../chat/TimelineWorkEntryRow.logic";
import { WorkLogButton, WorkLogList, WorkLogRow } from "../chat/WorkLog";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";
import {
  deriveActivityToolCalls,
  deriveLatestChangedTurn,
  resolveActivityServing,
} from "./activityPanel.logic";

export interface ActivityPanelActions {
  readonly onOpenTurnDiff: (
    runId: RunId,
    filePath: string | null,
    repositoryPath: string | null,
  ) => void;
  readonly onOpenToolDiff: ((target: ToolCallDiffTarget) => void) | undefined;
  readonly onOpenAllChanges: (() => void) | undefined;
  readonly onRevealApproval: (requestId: string) => void;
}

const APPROVAL_KIND_LABEL = {
  command: msg("Command approval"),
  "file-change": msg("File change approval"),
  "file-read": msg("File read approval"),
  permission: msg("App permission approval"),
  "mcp-elicitation": msg("App access approval"),
} satisfies Record<PendingApproval["requestKind"], string>;

/** Subscribes to the thread only while the panel is shown. */
export function ActivityPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
  readonly actions: ActivityPanelActions;
}) {
  if (!props.visible) return null;
  return <ActivityPanelContent threadRef={props.threadRef} actions={props.actions} />;
}

function ActivityPanelContent({
  threadRef,
  actions,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly actions: ActivityPanelActions;
}) {
  const gt = useGT();
  const m = useMessages();
  const shell = useQuietThreadShell(threadRef);
  const structure = useQuietThreadProjection(threadRef);
  const checkpointSummaries = useThreadCheckpointSummaries(threadRef);
  const providersByEnvironment = useEnvironmentProviders();
  const project = useProject(
    shell === null ? null : scopeProjectRef(threadRef.environmentId, shell.projectId),
  );
  const projection = structure?.projection ?? null;
  if (shell === null || projection === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <ActivityIcon aria-hidden className="size-6 text-muted-foreground/60" />
        <p className="text-sm font-medium">
          <T>No activity yet</T>
        </p>
      </div>
    );
  }
  const workspaceRoot = shell.worktreePath ?? project?.workspaceRoot ?? undefined;
  const serving = resolveActivityServing({
    modelSelection: shell.modelSelection,
    runtimeInstanceId: shell.runtime?.providerInstanceId,
    reportedSelection: deriveReportedModelSelection(projection),
    providers: providersByEnvironment.get(threadRef.environmentId) ?? [],
  });
  const toolCalls = deriveActivityToolCalls(projection, m);
  const approvals = derivePendingApprovals(derivePendingThreadRequests(projection).approvals);
  const taskList = findLatestTaskList(projection);
  const changedTurn = deriveLatestChangedTurn(checkpointSummaries);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <div className="flex min-h-9 min-w-0 items-center gap-2 border-b border-border/65 px-4 text-xs">
        {serving.provider ? (
          <ProviderInstanceIcon
            driverKind={serving.provider.driver}
            displayName={serving.account ?? serving.provider.driver}
            acpRegistryIconUrl={serving.provider.iconUrl}
            iconClassName="size-3.5 shrink-0"
          />
        ) : null}
        <span className="min-w-0 truncate text-foreground/90">
          {serving.account ? `${serving.model} · ${serving.account}` : serving.model}
        </span>
      </div>

      {approvals.length > 0 ? (
        <ThreadDetailsSection headingId="activity-approvals-heading" title={gt`Waiting for you`}>
          <WorkLogList>
            {approvals.map((approval) => (
              <WorkLogButton
                key={approval.requestId}
                aria-label={gt`Go to approval: ${{
                  request: approval.detail || m(APPROVAL_KIND_LABEL[approval.requestKind]),
                }}`}
                icon={<ShieldIcon aria-hidden className="size-4 shrink-0 text-warning" />}
                label={approval.detail || m(APPROVAL_KIND_LABEL[approval.requestKind])}
                trailing={
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {m(APPROVAL_KIND_LABEL[approval.requestKind])}
                  </span>
                }
                onClick={() => actions.onRevealApproval(approval.requestId)}
              />
            ))}
          </WorkLogList>
        </ThreadDetailsSection>
      ) : null}

      {taskList ? <ThreadDetailsTasks plan={taskList} compact={false} /> : null}

      <ThreadDetailsSection headingId="activity-tool-calls-heading" title={gt`Tool calls`}>
        {toolCalls.entries.length === 0 ? (
          <p className="px-2.5 text-xs text-muted-foreground">
            <T>No tool calls in the latest turn.</T>
          </p>
        ) : (
          <WorkLogList>
            {toolCalls.hiddenCount > 0 ? (
              <p className="px-2.5 pb-1 text-xs text-muted-foreground">
                {gt`${plural(
                  { count: toolCalls.hiddenCount },
                  {
                    one: part`${{ count: toolCalls.hiddenCount }} earlier call in this turn`,
                    other: part`${{ count: toolCalls.hiddenCount }} earlier calls in this turn`,
                  },
                )}`}
              </p>
            ) : null}
            {toolCalls.entries.map((entry) => (
              <ActivityToolCallRow
                key={entry.id}
                entry={entry}
                workspaceRoot={workspaceRoot}
                onOpenToolDiff={actions.onOpenToolDiff}
              />
            ))}
          </WorkLogList>
        )}
      </ThreadDetailsSection>

      {changedTurn ? (
        <ThreadDetailsSection
          headingId="activity-changed-files-heading"
          title={gt`Changed in the latest turn`}
          actions={
            <>
              <DiffStatLabel
                additions={changedTurn.totals.additions}
                deletions={changedTurn.totals.deletions}
                layout="inline"
                className="text-2xs"
              />
              {actions.onOpenAllChanges ? (
                <Button variant="ghost-muted" size="micro" onClick={actions.onOpenAllChanges}>
                  <T>All changes</T>
                </Button>
              ) : null}
            </>
          }
        >
          <WorkLogList>
            {changedTurn.files.map((file) => (
              <WorkLogButton
                key={file.key}
                title={file.displayPath}
                label={file.displayPath}
                trailing={
                  <DiffStatLabel
                    additions={file.additions}
                    deletions={file.deletions}
                    className="shrink-0 text-xs"
                  />
                }
                onClick={() =>
                  actions.onOpenTurnDiff(changedTurn.runId, file.filePath, file.repositoryPath)
                }
              />
            ))}
            {changedTurn.hiddenCount > 0 ? (
              <p className="px-2.5 pt-1 text-xs text-muted-foreground">
                {gt`${plural(
                  { count: changedTurn.hiddenCount },
                  {
                    one: part`${{ count: changedTurn.hiddenCount }} more file in the diff`,
                    other: part`${{ count: changedTurn.hiddenCount }} more files in the diff`,
                  },
                )}`}
              </p>
            ) : null}
          </WorkLogList>
        </ThreadDetailsSection>
      ) : null}
    </div>
  );
}

function ActivityToolCallRow({
  entry,
  workspaceRoot,
  onOpenToolDiff,
}: {
  readonly entry: WorkLogEntry;
  readonly workspaceRoot: string | undefined;
  readonly onOpenToolDiff: ((target: ToolCallDiffTarget) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const failed = workEntryDisplayIndicatesToolFailure(entry);
  const running = entry.toolLifecycleStatus === "inProgress";
  const label = workEntryDisplayLabel(entry, workspaceRoot, m);
  const icon = (
    <span
      className={cn(
        "flex size-4 items-center justify-center",
        failed ? failedToolIconClassName : "text-icon-muted",
      )}
    >
      <ToolActivityIconView
        icon={entry.toolIcon ?? entry.toolSource?.icon}
        fallbackName={workEntryIconName(entry)}
        className="block size-4 shrink-0 stroke-2"
        muted
      />
    </span>
  );
  const trailing = failed ? (
    <span className="shrink-0 text-xs text-destructive">{gt`Failed`}</span>
  ) : running ? (
    <span className="shrink-0 text-xs text-info">{gt`Running`}</span>
  ) : null;
  const projected = entry.projectedItem;
  if (projected?.item.type === "file_change" && onOpenToolDiff) {
    const target = {
      threadId: projected.sourceThreadId,
      itemId: projected.sourceItemId,
      revision: turnItemDetailRevision(projected.item),
    };
    return (
      <WorkLogButton
        data-work-entry-id={entry.id}
        aria-label={gt`Open diff: ${{ label }}`}
        icon={icon}
        label={label}
        trailing={trailing}
        onClick={() => onOpenToolDiff(target)}
      />
    );
  }
  return <WorkLogRow data-work-entry-id={entry.id} icon={icon} label={label} trailing={trailing} />;
}
