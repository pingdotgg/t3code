import { useSleepingQuestions } from "../thread/ForkQuestionSnooze.tsx";
import { truncateEnd } from "@t3tools/client-runtime/thread-pull-requests";
import { ForkInboxBar } from "../thread/ForkInboxBar.tsx";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useState } from "react";
import { View } from "nitro-ui-renderer";
import { environmentThreadDetails } from "../../state/threads.ts";
import { forkInbox } from "../../state/forkInbox.ts";
import { MessageMarkdown } from "../thread/MessageMarkdown.tsx";
import { ForkTaskBar } from "../thread/ForkTaskBar.tsx";
import { AgentRequestCard } from "../thread/AgentRequestCards.tsx";
import { useEnvironmentScope } from "../../state/server.ts";
import { MenuChips } from "../../ui/MenuChips.tsx";
import { PendingUserInputCard } from "../thread/RequestCards.tsx";

const keyOf = (t: EnvironmentThreadShell) => JSON.stringify([t.environmentId, t.id]);
export function ForkWaitingCards({ threads }: { threads: readonly EnvironmentThreadShell[] }) {
  const [selected, setSelected] = useState("");
  const thread = threads.find((t) => keyOf(t) === selected) ?? threads[0];
  if (!thread) return null;
  return (
    <View layout={{ gap: 8 }}>
      {threads.length > 1 && (
        <MenuChips
          inset={20}
          groups={threads.map((t) => ({
            id: keyOf(t),
            label: truncateEnd(t.title, 24),
            icon: "bubble.left",
            active: thread === t,
            onPress: () => setSelected(keyOf(t)),
          }))}
        />
      )}
      <WaitingThread key={keyOf(thread)} thread={thread} />
    </View>
  );
}
function WaitingThread({ thread }: { thread: EnvironmentThreadShell }) {
  const threadRef = { environmentId: thread.environmentId, threadId: thread.id };
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const [selected, setSelected] = useState("");
  const choices = pending?.userInputs ?? [];
  const sleeping = useSleepingQuestions(choices);
  const awake = choices.filter((r) => !sleeping.has(r.requestId));
  const request = awake.find((r) => r.requestId === selected) ?? awake[0];
  const { drafts } = useAtomValue(forkInbox.inboxAtom);
  const visible = useAtomValue(environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef));
  const actionable = visible.filter(
    ({ sourceThreadId, visibility, item }) =>
      sourceThreadId === thread.id &&
      visibility === "local" &&
      ((item.type === "secret_request" &&
        item.secretStatus === "pending" &&
        item.status === "waiting") ||
        (item.type === "comma_draft" && item.draftStatus === "open")),
  );
  return (
    <View layout={{ gap: 8 }}>
      {actionable.map((row) => {
        const context =
          row.item.type === "comma_draft"
            ? drafts
                .find(
                  (d) =>
                    d.turnItemId === row.item.id &&
                    d.environmentId === thread.environmentId &&
                    d.threadId === thread.id,
                )
                ?.context.join("\n\n")
            : null;
        return (
          <View key={row.item.id} layout={{ gap: 8 }}>
            {context ? (
              <View layout={{ paddingHorizontal: 16 }}>
                <MessageMarkdown threadRef={threadRef} text={context} />
              </View>
            ) : null}
            <AgentRequestCard environmentId={thread.environmentId} projectedItem={row} />
          </View>
        );
      })}
      <View layout={{ gap: 8, paddingHorizontal: 16 }}>
        {thread.botId && <ForkTaskBar thread={thread} inline />}
        {(choices.length > 1 || sleeping.size > 0) && (
          <ForkInboxBar
            choices={choices}
            threadRef={threadRef}
            sleeping={sleeping}
            selected={request?.requestId ?? ""}
            select={setSelected}
          />
        )}
        {request && (
          <PendingUserInputCard
            inline
            key={request.requestId}
            threadRef={threadRef}
            request={request}
            canOperate={canOperate}
            onStop={null}
            composerShowsStop={false}
          />
        )}
      </View>
    </View>
  );
}
