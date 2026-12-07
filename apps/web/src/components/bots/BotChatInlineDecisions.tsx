import { useAtomValue } from "@effect/atom-react";
import { selectPendingBotDecisions } from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type {
  BotDecisionId,
  BotDecisionResolveInput,
  BotProfile,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { BotDecisionCard } from "./BotDecisionCard";
import { useResolveBotDecision } from "./useResolveBotDecision";

const INLINE_DECISIONS_LIMIT = 30;

/**
 * Execution approval cards rendered inline at the end of a bot's chat timeline so they scroll
 * naturally with the conversation instead of floating over messages or opening another tab.
 */
export function BotChatInlineDecisions({
  environmentId,
  threadId,
  targetThreadId,
  bot,
  isActiveSession,
  framed = true,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly bot: BotProfile;
  readonly isActiveSession: boolean;
  readonly framed?: boolean;
}) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const [settledInView, setSettledInView] = useState<ReadonlyArray<BotDecisionId>>([]);
  const canResolveDecision = useAtomValue(
    botPlatformEnvironment.decisionsResolve.permissionAtom(environmentId),
  );
  const decisionsQuery = useEnvironmentQuery(
    canResolveDecision
      ? botPlatformEnvironment.decisionsList({
          environmentId,
          input: { botId: bot.id, limit: INLINE_DECISIONS_LIMIT },
        })
      : null,
  );
  const policyQuery = useEnvironmentQuery(
    canResolveDecision
      ? botPlatformEnvironment.autonomyGetPolicy({ environmentId, input: { botId: bot.id } })
      : null,
  );

  const allDecisions = decisionsQuery.data?.decisions ?? [];
  const pendingDecisions = canResolveDecision
    ? selectPendingBotDecisions(allDecisions, nowMs).filter(
        (decision) => isActiveSession || decision.threadId === threadId,
      )
    : [];
  const pendingIds = new Set(pendingDecisions.map((decision) => decision.id));
  const settledIdSet = new Set(settledInView);
  const settledReceipts = allDecisions.filter(
    (decision) =>
      decision.state !== "pending" && settledIdSet.has(decision.id) && !pendingIds.has(decision.id),
  );
  const visibleDecisions = [...settledReceipts, ...pendingDecisions].toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );

  const { busyDecisionId, canResolve, resolve } = useResolveBotDecision({
    environmentId,
    botId: bot.id,
    botName: bot.name,
    targetThreadId,
    decisions: allDecisions,
  });

  if (!canResolve || visibleDecisions.length === 0) return null;

  const protectedDomains = policyQuery.data?.policy.protectedDomains;

  const handleResolve = async (input: BotDecisionResolveInput) => {
    const ok = await resolve(input);
    if (ok) {
      setSettledInView((current) =>
        current.includes(input.decisionId) ? current : [...current, input.decisionId],
      );
    }
  };

  const content = (
    <section
      aria-label={gt("Pending approvals for {name}", { name: bot.name })}
      data-slot="bot-inline-decisions"
      className="flex flex-col gap-2 py-1"
    >
      {visibleDecisions.map((decision) => (
        <BotDecisionCard
          key={decision.id}
          decision={decision}
          onResolve={(input) => void handleResolve(input)}
          busy={busyDecisionId === decision.id}
          {...(protectedDomains !== undefined ? { protectedDomains } : {})}
          surface="default"
        />
      ))}
    </section>
  );

  if (!framed) return content;

  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane pt-2">{content}</div>
    </div>
  );
}
