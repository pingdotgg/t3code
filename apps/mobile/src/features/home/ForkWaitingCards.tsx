import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useState } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { useSharedValue, useDerivedValue } from "react-native-reanimated";
import { Chip } from "../../components/ui/Chip";
import { forkInbox } from "../../state/fork-inbox";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadRequestsForInbox } from "../../state/use-selected-thread-requests";
import { ForkInboxBar } from "../threads/ForkInboxBar";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { SecretRequestCard } from "../threads/SecretRequestCard";
import { CommaDraftCard } from "../threads/CommaDraftCard";
import { ForkThreadTasks, useForkWaiting } from "../threads/ForkThreadTasks";
import { PendingUserInputCard, QuestionText } from "../threads/PendingUserInputCard";

const keyOf = (t: EnvironmentThreadShell) => JSON.stringify([t.environmentId, t.id]);

export function useForkWaitingThreads(threads: readonly EnvironmentThreadShell[]) {
  const { tasks, secretThreads, drafts, questions } = useForkWaiting();
  const waiting = new Set(
    [
      ...secretThreads,
      ...tasks,
      ...drafts,
      ...questions.filter((q) => q.questions[0]?.forkSnoozedUntil),
    ].map((ref) => JSON.stringify([ref.environmentId, ref.threadId])),
  );
  return threads.filter(
    (t) => t.archivedAt === null && (t.hasPendingUserInput || waiting.has(keyOf(t))),
  );
}

export function ForkWaitingCards({
  threads,
  openThread,
}: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly openThread: (thread: EnvironmentThreadShell) => void;
}) {
  const [selected, setSelected] = useState("");
  const thread = threads.find((t) => keyOf(t) === selected) ?? threads[0];
  if (!thread) return null;
  return (
    <View className="pb-3">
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
            trailingIcon={thread === t ? "chevron.right" : undefined}
            onPress={() => (thread === t ? openThread(t) : setSelected(keyOf(t)))}
          />
        ))}
      </ScrollView>
      <View key={keyOf(thread)} className="gap-3">
        <WaitingThread thread={thread} />
        <WaitingActions thread={thread} />
        {thread.botId && <ForkThreadTasks thread={thread} inline />}
      </View>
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
  if (!request) return <ForkInboxBar {...inboxBar} />;
  return (
    <>
      {(inboxBar.choices.length > 1 || inboxBar.snoozed.length > 0) && (
        <ForkInboxBar {...inboxBar} />
      )}
      <View className="px-4">
        <PendingUserInputCard
          inline
          onLater={inboxBar.onLater}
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

function WaitingActions({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const { environmentId, id: threadId } = thread;
  const { drafts } = useAtomValue(forkInbox.inboxAtom);
  const items = useAtomValue(
    environmentThreadDetails.visibleTurnItemsAtom({ environmentId, threadId }),
  );
  const iconColor = useControlTheme().colors["--color-icon-subtle"];
  return (
    <>
      {items.map((projected) => {
        const { item, visibility, sourceThreadId } = projected;
        if (visibility !== "local" || sourceThreadId !== threadId) return null;
        if (
          item.type === "secret_request" &&
          item.secretStatus === "pending" &&
          item.status === "waiting"
        )
          return (
            <View key={item.id} className="px-4">
              <SecretRequestCard
                threadId={threadId}
                projectedItem={projected}
                environmentId={environmentId}
                iconColor={iconColor}
              />
            </View>
          );
        if (item.type !== "comma_draft" || item.draftStatus !== "open") return null;
        const context = drafts
          .find(
            (d) =>
              d.threadId === threadId &&
              d.environmentId === environmentId &&
              d.turnItemId === item.id,
          )
          ?.context.join("\n\n");
        return (
          <View key={item.id} className="gap-2 px-4">
            {context ? (
              <QuestionText
                markdown={context}
                environmentId={environmentId}
                threadId={threadId}
                workspaceRoot={thread.worktreePath}
                setDirection={undefined}
                preserveSoftBreaks
              />
            ) : null}
            <CommaDraftCard
              threadId={threadId}
              environmentId={environmentId}
              projectedItem={projected}
            />
          </View>
        );
      })}
    </>
  );
}
