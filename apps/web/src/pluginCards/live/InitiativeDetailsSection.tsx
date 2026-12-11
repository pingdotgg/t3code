import type {
  EnvironmentId,
  PluginAgentRun,
  PluginLiveInitiative,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, LayersIcon } from "lucide-react";

import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { ThreadDetailsControl } from "~/components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "~/components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "~/components/chat/threadDetailsPanelStyles";
import { UsageRow } from "~/components/chat/ThreadDetailsUsage";
import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";

import { agentModelName, engineDriverKind, useAgentModelCatalog } from "./agentModels.logic";
import { useThreadInitiative } from "./liveAtoms";
import { formatAsOf, initiativeMetrics } from "./liveStateIndex";

function RunningAgentsTooltip({
  environmentId,
  agents,
  parts,
}: {
  readonly environmentId: EnvironmentId;
  readonly agents: ReadonlyArray<PluginAgentRun>;
  readonly parts: PluginLiveInitiative["parts"];
}) {
  const gt = useGT();
  const messages = useMessages();
  const catalog = useAgentModelCatalog(environmentId);
  const partTitles = new Map(parts.map(({ id, title }) => [id, title]));
  const roles = {
    driver: gt("driver", { $context: "agent role" }),
    supervisor: gt("supervisor", { $context: "agent role" }),
    executor: gt("executor", { $context: "agent role" }),
    reviewer: gt("reviewer", { $context: "agent role" }),
    fixer: gt("fixer", { $context: "agent role" }),
    judge: gt("judge", { $context: "agent role" }),
    other: gt("other", { $context: "agent role" }),
  };
  const seen = new Map<string, number>();
  return agents.map((agent) => {
    const model = agentModelName(agent, catalog, messages);
    const driverKind = engineDriverKind(agent.engine);
    const role = roles[agent.role];
    const identity = JSON.stringify([agent.engine, agent.model, agent.role, agent.part]);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    return (
      <span key={`${identity}#${occurrence}`} className="flex items-center gap-1.5 text-foreground">
        {driverKind === null ? null : (
          <ProviderInstanceIcon driverKind={driverKind} displayName={model} size="compact" />
        )}
        <span>
          {agent.part === null
            ? gt("{model} · {role}", { model, role })
            : gt("{model} · {role}, {part}", {
                model,
                role,
                part: partTitles.get(agent.part) ?? agent.part,
              })}
        </span>
      </span>
    );
  });
}

export function InitiativeDetailsSection({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const messages = useMessages();
  const initiative = useThreadInitiative(environmentId, threadId);
  const nowMinute = useNowMinute();
  if (initiative === null) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-initiative-heading"
      title={gt("Initiative", { $context: "a multi-part plan an agent runs" })}
      actions={
        <span className="text-3xs leading-none text-muted-foreground">
          {formatAsOf(initiative.asOf, `${nowMinute}:00Z`, messages)}
        </span>
      }
    >
      <div className="flex flex-col">
        <ThreadDetailsControl
          render={<Link to="/board" search={{ environmentId, slug: initiative.slug }} />}
        >
          <LayersIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
            {initiative.title ?? initiative.slug}
          </span>
          <ChevronRightIcon className={THREAD_DETAILS_PANEL_CHEVRON_CLASS} aria-hidden />
        </ThreadDetailsControl>
        <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
          {initiativeMetrics(initiative, messages).map((metric) => (
            <UsageRow
              key={metric.label}
              label={metric.label}
              fill={metric.fill === null ? null : metric.fill * 100}
              tone={metric.tone}
              value={metric.value}
              tooltip={
                metric.agents?.length ? (
                  <RunningAgentsTooltip
                    environmentId={environmentId}
                    agents={metric.agents}
                    parts={initiative.parts}
                  />
                ) : (
                  <span className="text-foreground">{metric.tooltip}</span>
                )
              }
            />
          ))}
        </div>
      </div>
    </ThreadDetailsSection>
  );
}
