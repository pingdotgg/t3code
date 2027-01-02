import {
  workflowMemberModelSelection,
  workflowProgress,
  type SubagentWorkflowGroup,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react";
import { ChevronDownIcon, SquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { AgentElapsed, WorkflowMemberElapsed } from "./AgentElapsed";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { ThreadRelationshipIcon } from "./ThreadRelationshipIcon";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { cn } from "../../lib/utils";
import { textDirection } from "~/textDirection";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { CollapsibleSectionHeader, SectionHeaderStatus } from "../ui/collapsible-section-header";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import {
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "./threadDetailsPanelStyles";

export function phaseElapsed(phase: SubagentWorkflowGroup["phases"][number]) {
  const instants = (key: "startedAt" | "completedAt") =>
    phase.members
      .map((member) => member[key])
      .filter((value) => value !== null)
      .sort();
  const running = phase.state === "running";
  const startedAt = instants("startedAt")[0] ?? null;
  const completedAt = running ? null : (instants("completedAt").at(-1) ?? null);
  return {
    status: running ? ("running" as const) : ("completed" as const),
    startedAt: running || completedAt !== null ? startedAt : null,
    completedAt,
  };
}

const PHASE_STATUS_LABEL = {
  running: msg({ context: "workflow phase status" })`running`,
  failed: msg({ context: "workflow phase status" })`failed`,
  stopped: msg({ context: "workflow phase status" })`stopped`,
  done: msg({ context: "workflow phase status" })`done`,
  "not started": msg({ context: "workflow phase status" })`not started`,
} satisfies Record<ReturnType<typeof phaseStatusLabel>, string | Msg>;

function phaseStatusLabel(phase: SubagentWorkflowGroup["phases"][number]) {
  if (phase.state === "running") return "running";
  if (phase.members.some((member) => member.status === "failed")) return "failed";
  if (
    phase.members.some((member) => member.status === "cancelled" || member.status === "interrupted")
  ) {
    return "stopped";
  }
  return phase.state === "done" ? "done" : "not started";
}

function WorkflowAgentCount({ settled, count }: { settled: number; count: number }) {
  const gt = useGT();
  return gt`${plural(
    { count },
    {
      one: part`${{ settled }}/${{ count }} agent`,
      other: part`${{ settled }}/${{ count }} agents`,
    },
  )}`;
}

/** The second line of a workflow's Lineage row, which tells it apart from a plain subagent. */
export function WorkflowRowDetail({ group }: { readonly group: SubagentWorkflowGroup }) {
  const gt = useGT();
  const { phaseTitle, settledCount, agentCount } = workflowProgress(group);
  return (
    <span className="truncate text-2xs font-normal leading-4 tabular-nums text-muted-foreground">
      {gt({ context: "kind of agent, next to its name" })`Workflow`}
      {agentCount === 0 ? null : phaseTitle === null ? (
        <>
          {" · "}
          <WorkflowAgentCount settled={settledCount} count={agentCount} />
        </>
      ) : (
        <>
          {` · ${settledCount}/${agentCount} `}
          <bdi dir={textDirection(phaseTitle)}>{phaseTitle}</bdi>
        </>
      )}
    </span>
  );
}

function WorkflowMemberRow({
  environmentId,
  member,
  providerInstanceId,
  provider,
  providers,
  providerEntries,
  driver,
  onOpen,
}: {
  environmentId: EnvironmentId;
  member: RuntimeSubagent;
  providerInstanceId: ProviderInstanceId;
  provider: ServerProvider | undefined;
  providers: ReadonlyArray<ServerProvider> | undefined;
  providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  driver: ProviderDriverKind | undefined;
  onOpen: (threadId: string, intent: SideThreadOpenIntent) => void;
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const threadId = member.childThreadId;
  const canOpen = threadId !== null;
  return (
    <li>
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <ThreadDetailsControl
              part="row"
              aria-label={gt`Open ${{ title: member.title }} chat`}
              disabled={!canOpen}
              {...(canOpen ? trigger((intent) => onOpen(threadId, intent)) : {})}
            />
          }
        >
          <ThreadRelationshipIcon
            driver={driver}
            provider={provider}
            providerEntries={providerEntries}
            status={member.status}
          />
          <span className="min-w-0 flex-1 truncate text-left" dir={textDirection(member.title)}>
            {member.title}
          </span>
          <span className="sr-only">{member.status}</span>
          {member.cached || member.startedAt ? (
            <span className="shrink-0 text-2xs font-normal tabular-nums text-muted-foreground">
              <WorkflowMemberElapsed environmentId={environmentId} member={member} />
            </span>
          ) : null}
        </TooltipTrigger>
        <ThreadHoverCardPopup side="left">
          <SubagentTooltipContent
            title={member.title}
            model={member.model}
            providerInstanceId={providerInstanceId}
            origin="provider_native"
            modelSelection={workflowMemberModelSelection(member, providerInstanceId)}
            provider={provider}
            providers={providers}
            driver={driver}
            elapsed={<WorkflowMemberElapsed environmentId={environmentId} member={member} />}
            status={member.status}
            result={member.result ?? member.error}
            progress={member.progress}
          />
        </ThreadHoverCardPopup>
      </Tooltip>
    </li>
  );
}

export function ThreadLineageWorkflowRow({
  environmentId,
  group,
  header,
  providerInstanceId,
  provider,
  providers,
  providerEntries,
  driver,
  onOpenThread,
  onStop,
  stopping,
  stopDisabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly group: SubagentWorkflowGroup;
  readonly header: ReactNode;
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly driver: ProviderDriverKind | undefined;
  readonly onOpenThread: (threadId: string, intent: SideThreadOpenIntent) => void;
  readonly onStop?: (() => void) | undefined;
  readonly stopping: boolean;
  readonly stopDisabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [phaseOpen, setPhaseOpen] = useState<ReadonlyMap<number, boolean>>(() => new Map());
  const label = group.workflow.workflowName ?? group.workflow.title;
  const phases = group.phases.filter((phase) => phase.members.length > 0);
  return (
    <li className="group" data-workflow-expanded={expanded ? "" : undefined}>
      <div className={cn("relative", THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS)}>
        {header}
        {onStop ? (
          <div className="pointer-events-none absolute right-9 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  tone="destructive"
                  aria-label={gt`Stop workflow ${{ label }}`}
                  disabled={stopDisabled}
                  onClick={onStop}
                />
              }
              label={
                <>
                  <T>Stop entire workflow</T>
                </>
              }
              side="left"
            >
              {stopping ? (
                <Spinner aria-hidden size="xs" />
              ) : (
                <SquareIcon aria-hidden className="size-3 fill-current" />
              )}
            </SharedTooltipTrigger>
          </div>
        ) : null}
        <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
        <ThreadDetailsControl
          size="sm"
          variant="ghost"
          part="secondary"
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse ${{ label }}` : gt`Expand ${{ label }}`}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 text-muted-foreground transition-transform",
              expanded && "rotate-180",
            )}
          />
        </ThreadDetailsControl>
      </div>
      {expanded ? (
        <ul className="m-0 list-none p-0 ps-6.5">
          {phases.map((phase) => {
            const open = phaseOpen.get(phase.index) ?? phase.state === "running";
            const status = phaseStatusLabel(phase);
            return (
              <li key={phase.index}>
                <CollapsibleSectionHeader
                  variant="panel"
                  tone={phase.state === "running" ? "emphasized" : "muted"}
                  expanded={open}
                  aria-label={
                    open
                      ? gt`Collapse ${{ title: phase.title }} phase, ${{ status: m(PHASE_STATUS_LABEL[status]) }}`
                      : gt`Expand ${{ title: phase.title }} phase, ${{ status: m(PHASE_STATUS_LABEL[status]) }}`
                  }
                  onClick={() => setPhaseOpen((phases) => new Map(phases).set(phase.index, !open))}
                  accessory={
                    <>
                      {status === "failed" ? (
                        <SectionHeaderStatus>
                          <T context="workflow phase status">Failed</T>
                        </SectionHeaderStatus>
                      ) : null}
                      <span className="shrink-0 text-2xs font-normal tabular-nums">
                        <WorkflowAgentCount
                          settled={phase.settledCount}
                          count={phase.members.length}
                        />
                      </span>
                      <span className="shrink-0 text-2xs font-normal tabular-nums empty:hidden">
                        <AgentElapsed environmentId={environmentId} agent={phaseElapsed(phase)} />
                      </span>
                    </>
                  }
                >
                  {phase.title}
                </CollapsibleSectionHeader>
                {open ? (
                  <ul className="m-0 list-none p-0">
                    {phase.members.map((member) => (
                      <WorkflowMemberRow
                        environmentId={environmentId}
                        key={member.id}
                        member={member}
                        providerInstanceId={providerInstanceId}
                        provider={provider}
                        providers={providers}
                        providerEntries={providerEntries}
                        driver={driver}
                        onOpen={onOpenThread}
                      />
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
          {group.unphasedMembers.map((member) => (
            <WorkflowMemberRow
              environmentId={environmentId}
              key={member.id}
              member={member}
              providerInstanceId={providerInstanceId}
              provider={provider}
              providers={providers}
              providerEntries={providerEntries}
              driver={driver}
              onOpen={onOpenThread}
            />
          ))}
          {phases.length === 0 && group.unphasedMembers.length === 0 ? (
            <li className="px-2.5 py-1.5 text-2xs text-muted-foreground/70">
              <T>No agents yet</T>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}
