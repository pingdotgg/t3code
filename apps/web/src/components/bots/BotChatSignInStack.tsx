import { useAtomValue } from "@effect/atom-react";
import { selectLiveBotSignInCards } from "@t3tools/client-runtime/state/bot-platform";
import { selectPendingBotDecisions } from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type {
  BotDecisionId,
  BotDecisionResolveInput,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { BotDecisionCard } from "./BotDecisionCard";
import { BotSignInCard } from "./BotSignInCard";
import { useBotSessionForThread } from "./useBotPlatform";

const CHAT_PENDING_DECISIONS_LIMIT = 20;

// The live list replaces a settled card on the next refresh, so the stack keeps no local copy.
const ignoreCardChange = () => {};

/** Sign-in and decision cards a bot asked for, floating over its chat until each one is settled. */
export function BotChatSignInStack({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const [busyDecisionId, setBusyDecisionId] = useState<BotDecisionId | null>(null);
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const match = useBotSessionForThread(environmentId, threadId);
  const canSignIn = useAtomValue(botPlatformEnvironment.signInOpen.permissionAtom(environmentId));
  const canResolveDecision = useAtomValue(
    botPlatformEnvironment.decisionsResolve.permissionAtom(environmentId),
  );
  const resolveDecision = useAtomCommand(botPlatformEnvironment.decisionsResolve);
  const list = useEnvironmentQuery(
    match === null || !canSignIn
      ? null
      : botPlatformEnvironment.signInList({ environmentId, input: { botId: match.bot.id } }),
  );
  const decisionsList = useEnvironmentQuery(
    match === null || !canResolveDecision
      ? null
      : botPlatformEnvironment.decisionsList({
          environmentId,
          input: { botId: match.bot.id, state: "pending", limit: CHAT_PENDING_DECISIONS_LIMIT },
        }),
  );
  const policyQuery = useEnvironmentQuery(
    match === null || !canResolveDecision
      ? null
      : botPlatformEnvironment.autonomyGetPolicy({ environmentId, input: { botId: match.bot.id } }),
  );

  const cards = canSignIn ? selectLiveBotSignInCards(list.data?.cards ?? [], threadId) : [];
  const isActiveSession = match !== null && match.session.endedAt === null;
  const pendingDecisions = canResolveDecision
    ? selectPendingBotDecisions(decisionsList.data?.decisions ?? [], nowMs).filter(
        (decision) => isActiveSession || decision.threadId === threadId,
      )
    : [];

  if (match === null || (cards.length === 0 && pendingDecisions.length === 0)) return null;

  const protectedDomains = policyQuery.data?.policy.protectedDomains;

  const handleResolveDecision = async (input: BotDecisionResolveInput) => {
    if (!canResolveDecision || busyDecisionId !== null) return;
    setBusyDecisionId(input.decisionId);
    await resolveDecision({ environmentId, input });
    setBusyDecisionId(null);
  };

  return (
    <div
      className="pointer-events-auto mx-auto flex max-h-[46vh] w-full max-w-lg flex-col gap-2 overflow-y-auto px-4 pt-3 pb-1"
      data-slot="bot-chat-sign-in-stack"
    >
      {cards.map((card) => (
        <BotSignInCard
          key={card.id}
          environmentId={environmentId}
          card={card}
          onCardChange={ignoreCardChange}
          surface="glass"
        />
      ))}
      {pendingDecisions.map((decision) => (
        <BotDecisionCard
          key={decision.id}
          decision={decision}
          onResolve={(input) => void handleResolveDecision(input)}
          busy={busyDecisionId === decision.id}
          {...(protectedDomains !== undefined ? { protectedDomains } : {})}
          surface="glass"
        />
      ))}
    </div>
  );
}
