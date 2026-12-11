import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, LayersIcon } from "lucide-react";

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

import { agentModelName, useAgentModelCatalog } from "./agentModels.logic";
import { useThreadInitiative } from "./liveAtoms";
import { formatAsOf, initiativeMetrics } from "./liveStateIndex";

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
  const catalog = useAgentModelCatalog(environmentId);
  const nowMinute = useNowMinute();
  if (initiative === null) return null;

  const partTitles = new Map(initiative.parts.map(({ id, title }) => [id, title]));
  const agentLines = new Map<string, number>();
  const roleLabels = {
    driver: gt("driver"),
    supervisor: gt("supervisor"),
    executor: gt("executor"),
    reviewer: gt("reviewer"),
    fixer: gt("fixer"),
    judge: gt("judge"),
    other: gt("other"),
  };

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
                <span className="flex flex-col text-foreground">
                  {metric.agents === undefined
                    ? metric.tooltip
                    : metric.agents.map(({ engine, model, role, part }) => {
                        const name = agentModelName({ engine, model }, catalog, messages);
                        const detail =
                          role === "driver" || part === null
                            ? roleLabels[role]
                            : `${roleLabels[role]}, ${partTitles.get(part) || part}`;
                        const line = `${name} · ${detail}`;
                        const seen = agentLines.get(line) ?? 0;
                        agentLines.set(line, seen + 1);
                        return <span key={`${line}#${seen}`}>{line}</span>;
                      })}
                </span>
              }
            />
          ))}
        </div>
      </div>
    </ThreadDetailsSection>
  );
}
