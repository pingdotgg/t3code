import { useAtomValue } from "@effect/atom-react";
import { selectPendingBotDecisions } from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type {
  BotDecision,
  BotDecisionId,
  BotDecisionResolveInput,
  BotProfile,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { BotDecisionCard } from "./BotDecisionCard";
import { anchorBotDecisionsToRows, type BotTimelineAnchorRow } from "./botInlineDecisions.logic";
import { useBotSessionForThread } from "./useBotPlatform";
import { useResolveBotDecision } from "./useResolveBotDecision";

const INLINE_DECISIONS_LIMIT = 40;

export interface BotTimelineDecisionsContext {
  readonly botName: string;
  readonly byRowId: ReadonlyMap<string, ReadonlyArray<BotDecision>>;
  readonly unanchored: ReadonlyArray<BotDecision>;
  readonly busyDecisionId: BotDecisionId | null;
  readonly protectedDomains: ReadonlyArray<string> | undefined;
  readonly onResolve: (input: BotDecisionResolveInput) => void;
}

/**
 * Loads a bot's execution approvals and anchors them chronologically onto the triggering timeline
 * rows so earlier approvals stay with their turn instead of sticking to the latest message.
 */
export function useBotTimelineDecisions(
  threadRef: ScopedThreadRef | null,
  rows: ReadonlyArray<BotTimelineAnchorRow>,
): BotTimelineDecisionsContext | null {
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const [settledInView, setSettledInView] = useState<ReadonlyArray<BotDecisionId>>([]);
  const match = useBotSessionForThread(
    threadRef?.environmentId ?? null,
    threadRef?.threadId ?? null,
  );
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  const canResolveDecision = useAtomValue(
    botPlatformEnvironment.decisionsResolve.permissionAtom(environmentId),
  );
  const queryActive = match !== null && environmentId !== null && canResolveDecision;
  const decisionsQuery = useEnvironmentQuery(
    queryActive
      ? botPlatformEnvironment.decisionsList({
          environmentId,
          input: { botId: match.bot.id, limit: INLINE_DECISIONS_LIMIT },
        })
      : null,
  );
  const policyQuery = useEnvironmentQuery(
    queryActive
      ? botPlatformEnvironment.autonomyGetPolicy({ environmentId, input: { botId: match.bot.id } })
      : null,
  );

  const allDecisions = decisionsQuery.data?.decisions ?? [];
  const activeThreadId =
    match === null || threadId === null
      ? null
      : (match.mainSessions.find((candidate) => candidate.endedAt === null)?.threadId ?? threadId);

  const { busyDecisionId, canResolve, resolve } = useResolveBotDecision(
    match === null || environmentId === null || activeThreadId === null
      ? null
      : {
          environmentId,
          botId: match.bot.id,
          botName: match.bot.name,
          targetThreadId: activeThreadId,
          decisions: allDecisions,
        },
  );

  if (match === null || threadId === null || !canResolve) return null;

  const isActiveSession = match.session.endedAt === null;
  const threadScopedDecisions = allDecisions.filter(
    (decision) => decision.threadId === threadId || (isActiveSession && decision.threadId === null),
  );
  const anchored = anchorBotDecisionsToRows({
    rows,
    decisions: threadScopedDecisions,
    nowMs,
    settledInViewIds: new Set(settledInView),
  });

  if (anchored.byRowId.size === 0 && anchored.unanchored.length === 0) return null;

  const onResolve = (input: BotDecisionResolveInput) => {
    void resolve(input).then((ok) => {
      if (ok) {
        setSettledInView((current) =>
          current.includes(input.decisionId) ? current : [...current, input.decisionId],
        );
      }
    });
  };

  return {
    botName: match.bot.name,
    byRowId: anchored.byRowId,
    unanchored: anchored.unanchored,
    busyDecisionId,
    protectedDomains: policyQuery.data?.policy.protectedDomains,
    onResolve,
  };
}

function DecisionCardList({
  decisions,
  botName,
  busyDecisionId,
  protectedDomains,
  onResolve,
}: {
  readonly decisions: ReadonlyArray<BotDecision>;
  readonly botName: string;
  readonly busyDecisionId: BotDecisionId | null;
  readonly protectedDomains: ReadonlyArray<string> | undefined;
  readonly onResolve: (input: BotDecisionResolveInput) => void;
}) {
  const gt = useGT();
  return (
    <section
      aria-label={gt("Pending approvals for {name}", { name: botName })}
      data-slot="bot-inline-decisions"
      className="mt-3 mb-1 flex flex-col gap-2"
    >
      {decisions.map((decision) => (
        <BotDecisionCard
          key={decision.id}
          decision={decision}
          onResolve={onResolve}
          busy={busyDecisionId === decision.id}
          {...(protectedDomains !== undefined ? { protectedDomains } : {})}
          surface="default"
        />
      ))}
    </section>
  );
}

/** Inline approval cards anchored directly beneath their triggering timeline row. */
export function BotTimelineAnchoredDecisions({
  rowId,
  context,
}: {
  readonly rowId: string;
  readonly context: BotTimelineDecisionsContext | null;
}) {
  if (context === null) return null;
  const decisions = context.byRowId.get(rowId);
  if (decisions === undefined || decisions.length === 0) return null;
  return (
    <DecisionCardList
      decisions={decisions}
      botName={context.botName}
      busyDecisionId={context.busyDecisionId}
      protectedDomains={context.protectedDomains}
      onResolve={context.onResolve}
    />
  );
}

/** Fallback footer cards only for pending approvals outside the currently loaded timeline rows. */
export function BotTimelineUnanchoredDecisions({
  context,
}: {
  readonly context: BotTimelineDecisionsContext | null;
}) {
  if (context === null || context.unanchored.length === 0) return null;
  return (
    <div className="messages-timeline-row-frame">
      <div className="chat-content-lane pt-1">
        <DecisionCardList
          decisions={context.unanchored}
          botName={context.botName}
          busyDecisionId={context.busyDecisionId}
          protectedDomains={context.protectedDomains}
          onResolve={context.onResolve}
        />
      </div>
    </div>
  );
}

/** Standalone inline pending approval cards for an empty bot thread with no messages yet. */
export function BotChatInlineDecisions({
  environmentId,
  threadId,
  targetThreadId,
  bot,
  isActiveSession,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly bot: BotProfile;
  readonly isActiveSession: boolean;
}) {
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
        (decision) =>
          decision.threadId === threadId || (isActiveSession && decision.threadId === null),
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

  const handleResolve = (input: BotDecisionResolveInput) => {
    void resolve(input).then((ok) => {
      if (ok) {
        setSettledInView((current) =>
          current.includes(input.decisionId) ? current : [...current, input.decisionId],
        );
      }
    });
  };

  return (
    <DecisionCardList
      decisions={visibleDecisions}
      botName={bot.name}
      busyDecisionId={busyDecisionId}
      protectedDomains={policyQuery.data?.policy.protectedDomains}
      onResolve={handleResolve}
    />
  );
}
