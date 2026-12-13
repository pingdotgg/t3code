import { truncateEnd } from "@t3tools/client-runtime/thread-pull-requests";
import { ForkInboxBar } from "../thread/ForkInboxBar.tsx";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useState } from "react";
import { View } from "nitro-ui-renderer";
import { environmentThreadDetails } from "../../state/threads.ts";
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
  const request = choices.find((r) => r.requestId === selected) ?? choices[0];
  if (!request) return null;
  return (
    <View layout={{ gap: 8, paddingHorizontal: 16 }}>
      {choices.length > 1 && (
        <ForkInboxBar choices={choices} selected={request.requestId} select={setSelected} />
      )}
      <PendingUserInputCard
        inline
        key={request.requestId}
        threadRef={threadRef}
        request={request}
        canOperate={canOperate}
        onStop={null}
        composerShowsStop={false}
      />
    </View>
  );
}
