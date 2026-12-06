import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  ContextAgentBoardAgent,
  ContextAgentBoardAgentRole,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { groupBy } from "effect/Array";
import { msg, useGT, useMessages } from "gt-react";
import {
  BotIcon,
  ListChecksIcon,
  MergeIcon,
  ShieldCheckIcon,
  TargetIcon,
  type LucideIcon,
} from "lucide-react";

import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { contextAgentBoardEnvironment } from "../../state/contextAgentBoard";
import { useEnvironmentQuery } from "../../state/query";
import { AgentElapsed } from "../chat/AgentElapsed";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import {
  ThreadRelationshipIcon,
  threadRelationshipStatusLabel,
} from "../chat/ThreadRelationshipIcon";
import { ThreadLineageGroup } from "../chat/ThreadRelationshipsControl";
import { THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS } from "../chat/threadDetailsPanelStyles";
import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";

// The order rows take within a group: the agents doing a card's work first.
const ROLE_ORDER = {
  card: 0,
  card_verify: 1,
  outcome_verify: 2,
  goal_verify: 3,
  goal_merge: 4,
} satisfies Record<ContextAgentBoardAgentRole, number>;

const ROLE_ICONS = {
  card: BotIcon,
  card_verify: ListChecksIcon,
  outcome_verify: TargetIcon,
  goal_verify: ShieldCheckIcon,
  goal_merge: MergeIcon,
} satisfies Record<ContextAgentBoardAgentRole, LucideIcon>;

const byRoleThenNewest = (left: ContextAgentBoardAgent, right: ContextAgentBoardAgent) =>
  ROLE_ORDER[left.role] - ROLE_ORDER[right.role] ||
  Date.parse(right.startedAt) - Date.parse(left.startedAt);

const agentStatus = (agent: ContextAgentBoardAgent) => agent.status;

/** What the agent is for: the card it works on, or what it checks or resolves. */
function cardAgentTitle(agent: ContextAgentBoardAgent, resolve: MessageResolver): string {
  const card = agent.cardTitle ?? agent.cardId ?? agent.name;
  switch (agent.role) {
    case "card":
      return card;
    case "card_verify":
      return resolve(
        msg("Check {card}", { card, $context: "a context-agent agent checking a card" }),
      );
    case "outcome_verify":
      return resolve(
        msg("Outcome check", { $context: "a context-agent agent checking a Goal outcome" }),
      );
    case "goal_verify":
      return resolve(
        msg("Goal check", { $context: "a context-agent agent checking the Goal branch" }),
      );
    case "goal_merge":
      return resolve(
        msg("Branch conflicts", {
          $context: "a context-agent agent resolving the Goal branch's merge conflicts",
        }),
      );
  }
}

function CardAgentRow({ agent }: { readonly agent: ContextAgentBoardAgent }) {
  const m = useMessages();
  const title = cardAgentTitle(agent, m);
  const failed = agent.status === "failed";
  return (
    <li className="group relative flex h-8 items-center rounded-lg">
      <div className={cn(THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS, "flex items-center")}>
        <ThreadRelationshipIcon fallbackIcon={ROLE_ICONS[agent.role]} status={agent.status} />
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
      </div>
    </li>
  );
}

/**
 * The agents a context-agent thread's Goal runs on its board, running ones first. They are the
 * engine's, not T3 subagents, so they get their own block instead of joining the lineage.
 */
export function ThreadCardAgentsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const providers = useEnvironmentProviders().get(props.environmentId);
  const isContextAgent =
    providers?.find((provider) => provider.instanceId === shell?.providerInstanceId)?.driver ===
    "contextAgent";
  const { data } = useEnvironmentQuery(
    isContextAgent
      ? contextAgentBoardEnvironment.board({
          environmentId: props.environmentId,
          input: { threadId: props.threadId },
        })
      : null,
  );
  const agents = isContextAgent ? (data?.agents ?? []) : [];
  if (agents.length === 0) return null;
  const { running = [], finished = [] } = groupBy(agents.toSorted(byRoleThenNewest), (agent) =>
    agent.status === "running" ? "running" : "finished",
  );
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
    >
      <ThreadLineageGroup label={null} rows={running} expanded statusOf={agentStatus}>
        {(rows) => rows.map((agent) => <CardAgentRow key={agent.id} agent={agent} />)}
      </ThreadLineageGroup>
      <ThreadLineageGroup
        label={gt("Finished card agents")}
        rows={finished}
        expanded={false}
        statusOf={agentStatus}
      >
        {(rows) => rows.map((agent) => <CardAgentRow key={agent.id} agent={agent} />)}
      </ThreadLineageGroup>
    </ThreadDetailsSection>
  );
}
