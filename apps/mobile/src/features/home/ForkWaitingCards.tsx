import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useState } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { useSharedValue, useDerivedValue } from "react-native-reanimated";
import { Chip } from "../../components/ui/Chip";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadRequestsForInbox } from "../../state/use-selected-thread-requests";
import { ForkInboxBar } from "../threads/ForkInboxBar";
import { PendingUserInputCard } from "../threads/PendingUserInputCard";

const keyOf = (t: EnvironmentThreadShell) => JSON.stringify([t.environmentId, t.id]);

export function ForkWaitingCards({ threads }: { threads: readonly EnvironmentThreadShell[] }) {
  const [selected, setSelected] = useState("");
  const thread = threads.find((t) => keyOf(t) === selected) ?? threads[0];
  if (!thread) return null;
  return (
    <View className="pb-3">
      {threads.length > 1 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-2 px-4 pb-2"
        >
          {threads.map((t) => (
            <Chip
              key={keyOf(t)}
              label={t.title}
              selected={thread === t}
              onPress={() => setSelected(keyOf(t))}
            />
          ))}
        </ScrollView>
      )}
      <WaitingThread key={keyOf(thread)} thread={thread} />
    </View>
  );
}

function WaitingThread({ thread }: { thread: EnvironmentThreadShell }) {
  const { environmentId, id: threadId } = thread;
  const pending = useAtomValue(
    environmentThreadDetails.pendingRequestsAtom({ environmentId, threadId }),
  );
  const state = useThreadRequestsForInbox(thread, pending, true);
  const { activePendingUserInput: request, inboxBar } = state;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const { height } = useWindowDimensions();
  const maxHeight = useDerivedValue(() => height * 0.58);
  const progress = useSharedValue(1);
  const coverage = useSharedValue(0);
  if (!request) return null;
  return (
    <>
      {inboxBar.choices.length > 1 && <ForkInboxBar {...inboxBar} />}
      <View className="px-4">
        <PendingUserInputCard
          inline
          key={request.requestId}
          environmentId={environmentId}
          threadId={threadId}
          workspaceRoot={thread.worktreePath}
          canOperateThread={canOperate}
          pendingUserInput={request}
          maxHeight={maxHeight}
          collapsed={false}
          onToggleCollapsed={() => {}}
          cardProgress={progress}
          cardCoverage={coverage}
          drafts={state.activePendingUserInputDrafts}
          answers={state.activePendingUserInputAnswers}
          respondingUserInputId={state.respondingUserInputId}
          onSelectOption={state.onSelectUserInputOption}
          onChangeCustomAnswer={state.onChangeUserInputCustomAnswer}
          onSubmit={state.onSubmitUserInput}
          onDismiss={state.onDismissUserInput}
        />
      </View>
    </>
  );
}
