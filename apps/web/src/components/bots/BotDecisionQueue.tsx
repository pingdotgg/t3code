import { selectPendingBotDecisions } from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type { BotDecision, BotDecisionId, BotDecisionResolveInput } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { BotDecisionCard } from "./BotDecisionCard";

export type BotDecisionQueueFilter = "pending" | "recent";

export interface BotDecisionQueueProps {
  readonly decisions: ReadonlyArray<BotDecision>;
  readonly onResolve: (input: BotDecisionResolveInput) => void;
  readonly busyDecisionId?: BotDecisionId | null;
  readonly protectedDomains?: ReadonlyArray<string>;
  readonly surface?: "default" | "glass";
  /** Render a calm empty note when the selected view has no decisions. */
  readonly showEmptyState?: boolean;
  /** Render the Pending / Recent segmented filter. Defaults to true when recent decisions exist. */
  readonly showFilter?: boolean;
  readonly defaultFilter?: BotDecisionQueueFilter;
}

const timestampForSort = (decision: BotDecision): number => {
  const raw = decision.resolvedAt ?? decision.createdAt;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? 0 : parsed;
};

export function BotDecisionQueue({
  decisions,
  onResolve,
  busyDecisionId = null,
  protectedDomains,
  surface = "default",
  showEmptyState = false,
  showFilter,
  defaultFilter = "pending",
}: BotDecisionQueueProps) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const [filter, setFilter] = useState<BotDecisionQueueFilter>(defaultFilter);

  const pendingDecisions = selectPendingBotDecisions(decisions, nowMs);
  const recentDecisions = decisions
    .filter((decision) => decision.state !== "pending")
    .toSorted((left, right) => timestampForSort(right) - timestampForSort(left));

  const filterVisible = showFilter ?? recentDecisions.length > 0;
  const activeFilter: BotDecisionQueueFilter = filterVisible ? filter : "pending";
  const visibleDecisions = activeFilter === "pending" ? pendingDecisions : recentDecisions;

  if (!filterVisible && !showEmptyState && visibleDecisions.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-2" data-slot="bot-decision-queue">
      {filterVisible ? (
        <div className="flex items-center justify-between gap-2">
          <ToggleGroup
            aria-label={gt("Decision filter")}
            value={[activeFilter]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "pending" || value === "recent") setFilter(value);
            }}
          >
            <Toggle value="pending">
              {pendingDecisions.length > 0
                ? gt("Pending ({count})", { count: pendingDecisions.length })
                : gt("Pending")}
            </Toggle>
            <Toggle value="recent">
              {recentDecisions.length > 0
                ? gt("Recent ({count})", { count: recentDecisions.length })
                : gt("Recent")}
            </Toggle>
          </ToggleGroup>
        </div>
      ) : null}

      {visibleDecisions.length === 0 ? (
        <p className="py-2 text-xs text-muted-foreground">
          {activeFilter === "pending" ? (
            <T>No decisions waiting for review.</T>
          ) : (
            <T>No recent decisions yet.</T>
          )}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {visibleDecisions.map((decision) => (
            <BotDecisionCard
              key={decision.id}
              decision={decision}
              onResolve={onResolve}
              busy={busyDecisionId === decision.id}
              {...(protectedDomains !== undefined ? { protectedDomains } : {})}
              surface={surface}
            />
          ))}
        </div>
      )}
    </div>
  );
}
