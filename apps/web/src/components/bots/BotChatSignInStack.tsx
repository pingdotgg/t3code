import { useAtomValue } from "@effect/atom-react";
import { selectLiveBotSignInCards } from "@t3tools/client-runtime/state/bot-platform";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { BotSignInCard } from "./BotSignInCard";
import { useBotSessionForThread } from "./useBotPlatform";

// The live list replaces a settled card on the next refresh, so the stack keeps no local copy.
const ignoreCardChange = () => {};

/** Service sign-in cards a bot asked for, floating over its chat until each one is settled. */
export function BotChatSignInStack({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const match = useBotSessionForThread(environmentId, threadId);
  const canSignIn = useAtomValue(botPlatformEnvironment.signInOpen.permissionAtom(environmentId));
  const list = useEnvironmentQuery(
    match === null || !canSignIn
      ? null
      : botPlatformEnvironment.signInList({ environmentId, input: { botId: match.bot.id } }),
  );

  const cards = canSignIn ? selectLiveBotSignInCards(list.data?.cards ?? [], threadId) : [];
  if (match === null || cards.length === 0) return null;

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
    </div>
  );
}
