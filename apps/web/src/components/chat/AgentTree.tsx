import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  projectedSubagentsToRuntime,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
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
import type { ComponentProps, ReactNode } from "react";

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
import { agentTaskText, resolveAgentRole, type AgentRole } from "./agentTree.logic";
import { useAgentTreeSpawners } from "./agentTree.state";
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
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const { environmentId, viewedRef } = props.context;
  const provider = useEnvironmentProviders()
    .get(environmentId)
    ?.find((entry) => entry.instanceId === props.providerInstanceId);
  const { threadId, status } = props;
  const viewed = threadId === viewedRef.threadId;
  const className = cn(
    "block w-full min-w-0 rounded-lg border bg-card px-2.5 py-2 text-left",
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
      <span className="mt-1 line-clamp-3 text-xs text-foreground/85">{props.task}</span>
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
        })}
        task={task}
        // Resumable agents go idle when they finish; only their completion time says so.
        status={agent.status === "idle" && agent.completedAt !== null ? "completed" : agent.status}
        driver={record.driver}
        providerInstanceId={record.providerInstanceId}
        elapsed={agent.startedAt === null ? null : <AgentElapsed agent={agent} compact />}
      />
      {members.length > 0 ? (
        <Branches>
          {members.map((member) => (
            <AgentNode
              key={member.id}
              context={context}
              agent={member}
              record={record}
              members={[]}
              prompt=""
              ancestors={ancestors}
            />
          ))}
        </Branches>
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
    <Branches>
      {records.map((record) => {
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
      })}
    </Branches>
  );
}

/** Every agent under the open conversation's top thread, finished ones included. */
export function AgentTree({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const spawners = useAgentTreeSpawners(threadRef);
  const rootId = spawners[0] ?? threadRef.threadId;
  const rootRef = scopeThreadRef(environmentId, rootId);
  // The shell leaves out idle subagents, and with them which of them spawned others.
  useOpenThreadFamily(rootRef, true);
  const root = useQuietThreadShell(rootRef);
  const projection = useQuietThreadProjection(rootRef)?.projection;
  if (!projection || projection.subagents.length === 0) return null;
  const context = { environmentId, viewedRef: threadRef, spawners };
  const title = gt`Agent tree`;
  return (
    <section
      aria-label={title}
      className="dropdown-glass isolate flex min-h-0 flex-col overflow-hidden rounded-2xl"
      data-agent-tree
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
            status={root?.source.activityRunStatus ?? root?.source.status ?? null}
            providerInstanceId={projection.thread.providerInstanceId}
          />
          <SpawnedAgents context={context} threadId={rootId} ancestors={[rootId]} />
        </div>
      </ScrollArea>
    </section>
  );
}
