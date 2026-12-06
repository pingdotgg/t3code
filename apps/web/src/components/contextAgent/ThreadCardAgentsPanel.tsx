import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  ContextAgentBoardAgent,
  ContextAgentBoardAgentRole,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { groupBy } from "effect/Array";
import { useGT, useMessages } from "gt-react";
import { SquareKanbanIcon } from "lucide-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import { contextAgentBoardEnvironment } from "../../state/contextAgentBoard";
import { useEnvironmentQuery } from "../../state/query";
import { AgentElapsed } from "../chat/AgentElapsed";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import {
  ThreadRelationshipIcon,
  threadRelationshipStatusLabel,
} from "../chat/ThreadRelationshipIcon";
import { ThreadLineageGroup } from "../chat/ThreadRelationshipsControl";
import { CARD_AGENT_ROLE_ICONS, cardAgentTitle } from "./cardAgentPresentation";
import { useIsContextAgentThread } from "./contextAgentThread";
import { boardWaitingCount } from "./goalBoardPresentation";

// The order rows take within a group: the agents doing a card's work first.
const ROLE_ORDER = {
  card: 0,
  card_verify: 1,
  outcome_verify: 2,
  goal_verify: 3,
  goal_merge: 4,
} satisfies Record<ContextAgentBoardAgentRole, number>;

const byRoleThenNewest = (left: ContextAgentBoardAgent, right: ContextAgentBoardAgent) =>
  ROLE_ORDER[left.role] - ROLE_ORDER[right.role] ||
  Date.parse(right.startedAt) - Date.parse(left.startedAt);

const agentStatus = (agent: ContextAgentBoardAgent) => agent.status;

function CardAgentRow({
  agent,
  onOpen,
}: {
  readonly agent: ContextAgentBoardAgent;
  readonly onOpen: (title: string) => void;
}) {
  const m = useMessages();
  const title = cardAgentTitle(agent, m);
  const failed = agent.status === "failed";
  return (
    <li className="group relative flex h-8 items-center rounded-lg">
      <ThreadDetailsControl size="sm" variant="ghost" onClick={() => onOpen(title)}>
        <ThreadRelationshipIcon
          fallbackIcon={CARD_AGENT_ROLE_ICONS[agent.role]}
          status={agent.status}
        />
        <span className="min-w-0 flex-1 truncate text-left text-sm font-medium leading-4 text-foreground/85">
          {title}
        </span>
        {failed ? (
          <span className="shrink-0 text-2xs text-destructive">
            {threadRelationshipStatusLabel(agent.status, m)}
          </span>
        ) : (
          <span className="shrink-0 text-2xs font-normal tabular-nums text-muted-foreground">
            <AgentElapsed
              agent={{
                status: agent.status,
                startedAt: agent.startedAt,
                completedAt: agent.endedAt,
              }}
              compact
            />
          </span>
        )}
      </ThreadDetailsControl>
    </li>
  );
}

/**
 * The agents a context-agent thread's Goal runs on its board, running ones first. They are the
 * engine's, not T3 subagents, so they get their own block instead of joining the lineage. A row
 * opens the agent's conversation as a tab of the thread's panel, and the heading opens the board.
 */
export function ThreadCardAgentsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.environmentId, props.threadId);
  const shell = useQuietThreadShell(threadRef);
  const isContextAgent = useIsContextAgentThread(props.environmentId, shell?.providerInstanceId);
  const { data } = useEnvironmentQuery(
    isContextAgent
      ? contextAgentBoardEnvironment.board({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );
  const agents = isContextAgent ? (data?.agents ?? []) : [];
  // A Goal shows its board before its first card agent starts.
  const hasBoard = isContextAgent && data?.board != null;
  const waiting = isContextAgent ? boardWaitingCount(data) : 0;
  if (agents.length === 0 && !hasBoard) return null;
  const { running = [], finished = [] } = groupBy(agents.toSorted(byRoleThenNewest), (agent) =>
    agent.status === "running" ? "running" : "finished",
  );
  const renderRows = (rows: ReadonlyArray<ContextAgentBoardAgent>) =>
    rows.map((agent) => (
      <CardAgentRow
        key={agent.id}
        agent={agent}
        onOpen={(title) =>
          useRightPanelStore.getState().openContextAgent(threadRef, {
            subagentId: agent.id,
            title,
          })
        }
      />
    ));
  return (
    <ThreadDetailsSection
      headingId="thread-details-card-agents-heading"
      title={
        running.length > 0
          ? gt("Card agents · {runningCount} running", { runningCount: running.length })
          : gt("Card agents", {
              $context: "thread details section: agents a context-agent Goal runs",
            })
      }
      data-thread-card-agents-panel
      actions={
        hasBoard ? (
          <ThreadDetailsControl
            size="sm"
            variant="ghost"
            part="meta"
            onClick={() => useRightPanelStore.getState().openContextAgentBoard(threadRef)}
          >
            <SquareKanbanIcon aria-hidden className="size-3.5" />
            {gt("Board", { $context: "opens a context-agent Goal's board" })}
            {waiting === 0 ? null : (
              <span data-board-waiting-count className="text-warning-foreground tabular-nums">
                {gt("{count} waiting", {
                  count: waiting,
                  $context: "how many things a context-agent Goal asks a person about",
                })}
              </span>
            )}
          </ThreadDetailsControl>
        ) : null
      }
    >
      {agents.length === 0 ? (
        <p className="px-2.5 text-xs text-muted-foreground">{gt("No card agents yet.")}</p>
      ) : null}
      <ThreadLineageGroup label={null} rows={running} expanded statusOf={agentStatus}>
        {renderRows}
      </ThreadLineageGroup>
      <ThreadLineageGroup
        label={gt("Finished card agents")}
        rows={finished}
        expanded={false}
        statusOf={agentStatus}
      >
        {renderRows}
      </ThreadLineageGroup>
    </ThreadDetailsSection>
  );
}
