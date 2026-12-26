import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { resolveSubagentMetadata } from "@t3tools/client-runtime/state/subagent-display";
import { selectLatestSubagentsByChildThread } from "@t3tools/client-runtime/state/thread-relationships";
import { reconcileProjectedSubagentWithShell } from "@t3tools/client-runtime/state/thread-subagents";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { Fragment, useState, type ComponentProps, type ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useTurnItemDetail } from "../../state/queries";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { Badge } from "../ui/badge";
import { ScrollArea } from "../ui/scroll-area";
import { AgentElapsed } from "./AgentElapsed";
import {
  agentTaskText,
  isAgentFinished,
  isThreadWaiting,
  resolveAgentRole,
  settledGroup,
  stripModelTag,
  type AgentRole,
  type SettledGroup,
} from "./agentTree.logic";
import { useAgentTreeKept, useAgentTreeSpawners } from "./agentTree.state";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

const ROLE_LABELS = {
  orchestrator: msg({ context: "agent role" })`Orchestrator`,
  worker: msg({ context: "agent role" })`Worker`,
  reviewer: msg({ context: "agent role" })`Reviewer`,
  tester: msg({ context: "agent role" })`Tester`,
  researcher: msg({ context: "agent role" })`Researcher`,
  designer: msg({ context: "agent role" })`Designer`,
  planner: msg({ context: "agent role" })`Planner`,
} satisfies Record<AgentRole, unknown>;

interface TreeContext {
  readonly environmentId: EnvironmentId;
  readonly viewedRef: ScopedThreadRef;
  readonly spawners: ReadonlyArray<ThreadId>;
  readonly kept: ReadonlyArray<ThreadId>;
}

function tuckedGroup(context: TreeContext, agent: RuntimeSubagent): SettledGroup | null {
  return context.kept.includes(agent.childThreadId as ThreadId) ? null : settledGroup(agent);
}

function AgentCard(props: {
  context: TreeContext;
  threadId: ThreadId | null;
  role: AgentRole;
  task: string;
  status: string | null;
  driver?: ProviderDriverKind | undefined;
  providerInstanceId?: ProviderInstanceId | undefined;
  elapsed?: ReactNode;
  model?: string | null | undefined;
  modelSelection?: { readonly model: string } | undefined;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const { environmentId, viewedRef } = props.context;
  const provider = useEnvironmentProviders()
    .get(environmentId)
    ?.find((entry) => entry.instanceId === props.providerInstanceId);
  const { threadId, status } = props;
  const metadata =
    props.model || props.modelSelection
      ? resolveSubagentMetadata(
          { model: props.model ?? null, modelSelection: props.modelSelection, provider },
          m,
        )
      : null;
  const task = metadata
    ? stripModelTag(props.task, metadata.modelLabel, metadata.modelSlug)
    : props.task;
  const viewed = threadId === viewedRef.threadId;
  const className = cn(
    "group block w-full min-w-0 rounded-lg border bg-card px-2.5 py-2 text-left",
    viewed ? "border-ring" : "border-border",
  );
  const content = (
    <>
      <span className="flex min-w-0 items-center gap-2">
        <ThreadRelationshipIcon
          driver={provider?.driver ?? props.driver}
          provider={provider}
          status={status}
        />
        <Badge size="sm" variant={props.role === "orchestrator" ? "info" : "secondary"}>
          {m(ROLE_LABELS[props.role])}
        </Badge>
        <span
          className={cn(
            "ms-auto shrink-0 text-2xs",
            status === "failed" || status === "error"
              ? "text-destructive"
              : status === "completed"
                ? "text-success-foreground"
                : "text-muted-foreground",
          )}
        >
          {status === "completed"
            ? m(msg({ context: "agent status" })`Completed`)
            : threadRelationshipStatusLabel(status, m)}
          {props.elapsed ? <> · {props.elapsed}</> : null}
        </span>
      </span>
      {/* One line until hover or focus, where a title too long for it wraps above the model. */}
      <span className="mt-1 flex items-baseline gap-x-2 group-hover:flex-wrap group-focus-visible:flex-wrap">
        <span className="min-w-0 grow truncate text-xs text-foreground/85 group-hover:line-clamp-3 group-hover:whitespace-normal group-focus-visible:line-clamp-3 group-focus-visible:whitespace-normal">
          {task}
        </span>
        {metadata ? (
          <span className="ms-auto max-w-1/2 shrink-0 truncate text-2xs text-muted-foreground">
            {metadata.modelLabel}
          </span>
        ) : null}
      </span>
    </>
  );
  if (threadId === null || viewed) return <div className={className}>{content}</div>;
  return (
    <button
      type="button"
      className={cn(
        className,
        "cursor-pointer outline-none hover:border-ring/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )}
      {...trigger((intent) =>
        openSideThread({
          threadRef: scopeThreadRef(environmentId, threadId),
          panelRef: viewedRef,
          intent,
          navigate: (threadRef) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(threadRef),
            }),
        }),
      )}
    >
      {content}
    </button>
  );
}

/** Draws the line from the parent card above to each child card. */
function Branches({ children }: { children: ReactNode }) {
  return <ul className="ps-2">{children}</ul>;
}

function Branch(props: ComponentProps<"li">) {
  return (
    <li
      {...props}
      className="relative ps-4 pt-2 before:absolute before:start-0 before:top-0 before:h-full before:w-px before:bg-muted-foreground/45 last:before:h-6 after:absolute after:start-0 after:top-6 after:h-px after:w-4 after:bg-muted-foreground/45"
      data-agent-tree-branch
    />
  );
}

/** Branches whose settled agents wait behind a toggle per group at the end. */
function AgentBranches<T>(props: {
  items: ReadonlyArray<T>;
  group: (item: T) => SettledGroup | null;
  children: (item: T) => ReactNode;
}) {
  const gt = useGT();
  const [open, setOpen] = useState<Partial<Record<SettledGroup, boolean>>>({});
  const groups = [
    ["finished", gt`Finished`],
    ["failed", gt`Failed`],
  ] as const;
  return (
    <Branches>
      {props.items.filter((item) => props.group(item) === null).map(props.children)}
      {groups.map(([group, label]) => {
        const members = props.items.filter((item) => props.group(item) === group);
        if (members.length === 0) return null;
        return (
          <Fragment key={group}>
            <Branch>
              <button
                type="button"
                aria-expanded={open[group] === true}
                className="flex h-8 w-full cursor-pointer items-center gap-1 rounded-lg px-1 text-2xs font-medium text-muted-foreground outline-none select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => setOpen({ ...open, [group]: !open[group] })}
              >
                <ChevronRightIcon className={cn("size-3", open[group] && "rotate-90")} />
                {label} · {members.length}
              </button>
            </Branch>
            {open[group] ? members.map(props.children) : null}
          </Fragment>
        );
      })}
    </Branches>
  );
}

function AgentNode(props: {
  context: TreeContext;
  agent: RuntimeSubagent;
  record: OrchestrationV2Subagent;
  members: ReadonlyArray<RuntimeSubagent>;
  prompt: string;
  ancestors: ReadonlyArray<ThreadId>;
}) {
  const { context, record, members, ancestors } = props;
  const threadId = props.agent.childThreadId as ThreadId | null;
  const shell = useQuietThreadShell(
    threadId === null ? null : scopeThreadRef(context.environmentId, threadId),
  );
  // A follow-up can run on the agent's thread after its record settled.
  const [reconciled] =
    props.agent.id === record.id
      ? projectedSubagentsToRuntime([
          reconcileProjectedSubagentWithShell(record, shell?.source ?? null),
        ])
      : [];
  const agent = reconciled ?? props.agent;
  // The record settles when the agent's turn ends, even while it still waits on something.
  const waiting =
    props.agent.id === record.id &&
    ((record.parked === true && agent.status === "idle") ||
      (shell !== null && isThreadWaiting(shell.source)));
  const spawns =
    threadId !== null && context.spawners.includes(threadId) && !ancestors.includes(threadId);
  const task = agentTaskText(props.agent.workflowName ?? shell?.title ?? props.agent.title);
  return (
    <Branch>
      <AgentCard
        context={context}
        threadId={threadId}
        role={resolveAgentRole({
          prompt: props.prompt,
          title: task,
          spawnedAgents: spawns || members.length > 0,
          // A workflow member shares no thread of its own with this record.
          generated: props.agent.id === record.id ? shell?.source.agentRole : undefined,
        })}
        task={task}
        status={waiting ? "waiting" : isAgentFinished(agent) ? "completed" : agent.status}
        model={agent.model}
        modelSelection={shell?.source.modelSelection}
        driver={record.driver}
        providerInstanceId={record.providerInstanceId}
        elapsed={agent.startedAt === null ? null : <AgentElapsed agent={agent} compact />}
      />
      {members.length > 0 ? (
        <AgentBranches items={members} group={(member) => tuckedGroup(context, member)}>
          {(member) => (
            <AgentNode
              key={member.id}
              context={context}
              agent={member}
              record={record}
              members={[]}
              prompt=""
              ancestors={ancestors}
            />
          )}
        </AgentBranches>
      ) : null}
      {spawns ? (
        <SpawnedAgents context={context} threadId={threadId} ancestors={[...ancestors, threadId]} />
      ) : null}
    </Branch>
  );
}

/** Settled records reach the client without their prompt, which holds a delegated agent's role. */
function DelegatedAgentNode(
  props: Omit<ComponentProps<typeof AgentNode>, "prompt"> & {
    detail: Parameters<typeof useTurnItemDetail>[0];
  },
) {
  const { detail, ...node } = props;
  const item = useTurnItemDetail(detail).data?.item;
  return (
    <AgentNode {...node} prompt={item?.type === "subagent" ? item.prompt : node.record.prompt} />
  );
}

function SpawnedAgents(props: {
  context: TreeContext;
  threadId: ThreadId;
  ancestors: ReadonlyArray<ThreadId>;
}) {
  const { environmentId } = props.context;
  const projection = useQuietThreadProjection(
    scopeThreadRef(environmentId, props.threadId),
  )?.projection;
  if (!projection || projection.subagents.length === 0) return null;
  // Follow-ups to one agent are separate records on the same thread.
  const latest = selectLatestSubagentsByChildThread(projection.subagents);
  const records = projection.subagents.filter(
    (record) => record.childThreadId === null || latest.get(record.childThreadId) === record,
  );
  return (
    <AgentBranches
      items={records}
      group={(record) => {
        if (record.parked === true) return null;
        const groups = projectedSubagentsToRuntime([record]).map((agent) =>
          tuckedGroup(props.context, agent),
        );
        // A workflow goes where its own agent went, once every member has settled.
        return groups.includes(null) ? null : (groups[0] ?? null);
      }}
    >
      {(record) => {
        const [agent, ...members] = projectedSubagentsToRuntime([record]);
        if (agent === undefined) return null;
        const item =
          record.origin === "app_owned" && record.prompt === "" && record.promptOmitted === true
            ? projection.turnItems.find(
                (entry) => entry.type === "subagent" && entry.subagentId === record.id,
              )
            : undefined;
        const node = { context: props.context, agent, record, members, ancestors: props.ancestors };
        return item?.type === "subagent" ? (
          <DelegatedAgentNode
            key={record.id}
            {...node}
            detail={{
              environmentId,
              threadId: props.threadId,
              itemId: item.id,
              revision: turnItemDetailRevision(item),
            }}
          />
        ) : (
          <AgentNode key={record.id} {...node} prompt={record.prompt} />
        );
      }}
    </AgentBranches>
  );
}

/** Every agent under the open conversation's top thread, finished ones included. */
export function AgentTree({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const spawners = useAgentTreeSpawners(threadRef);
  const kept = useAgentTreeKept(threadRef);
  const rootId = spawners[0] ?? threadRef.threadId;
  const rootRef = scopeThreadRef(environmentId, rootId);
  // The shell leaves out idle subagents, and with them which of them spawned others.
  useOpenThreadFamily(rootRef, true);
  const root = useQuietThreadShell(rootRef);
  const projection = useQuietThreadProjection(rootRef)?.projection;
  if (!projection || projection.subagents.length === 0) return null;
  const context = { environmentId, viewedRef: threadRef, spawners, kept };
  const title = gt`Agent tree`;
  return (
    // Shrinks far faster than the usage card: the tree only gets the height left free.
    <div className="flex min-h-0 flex-[1_9999_auto] flex-col">
      <section
        aria-label={title}
        className="dropdown-glass pointer-events-auto isolate flex min-h-0 flex-col overflow-hidden rounded-2xl"
        data-agent-tree
        // Themes style the details card by this attribute; the tree is its second card.
        data-thread-details-card
      >
        <h3 className="shrink-0 px-4 pt-3 pb-1 text-2xs font-medium text-muted-foreground select-none">
          {title}
        </h3>
        <ScrollArea scrollFade className="min-h-0 flex-1">
          <div className="px-3 pt-1 pb-3">
            <AgentCard
              context={context}
              threadId={rootId}
              role="orchestrator"
              task={root?.title ?? projection.thread.title}
              status={
                root && isThreadWaiting(root.source)
                  ? "waiting"
                  : (root?.source.activityRunStatus ?? root?.source.status ?? null)
              }
              modelSelection={projection.thread.modelSelection}
              providerInstanceId={projection.thread.providerInstanceId}
            />
            <SpawnedAgents context={context} threadId={rootId} ancestors={[rootId]} />
          </div>
        </ScrollArea>
      </section>
    </div>
  );
}
