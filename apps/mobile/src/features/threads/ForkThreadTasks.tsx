import { useAtomValue } from "@effect/atom-react";
import {
  forkBotItemAnswer,
  forkBotItemDismiss,
  forkBotItemKey,
  forkInboxTasks,
} from "@t3tools/client-runtime/state/fork-bots";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  RuntimeRequestId,
  isForkBotItemSnoozed,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { useDerivedValue, useSharedValue } from "react-native-reanimated";
import { Chip } from "../../components/ui/Chip";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { forkInbox, useForkReply } from "../../state/fork-inbox";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadEnvironment } from "../../state/threads";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { ForkInboxBar } from "./ForkInboxBar";
import { PendingUserInputCard } from "./PendingUserInputCard";
import { useThreadListNow } from "./use-thread-list-now";

const { inboxAtom, queue } = forkInbox;
const draftsAtom = Atom.make(new Map<string, PendingUserInputDraftAnswer>()).pipe(Atom.keepAlive);
const busyAtom = Atom.family((_key: string) => Atom.make(false));

export function useForkWaiting() {
  const inbox = useAtomValue(inboxAtom);
  const now = Date.parse(useThreadListNow(inbox.items.map((entry) => entry.item)));
  return {
    ...inbox,
    tasks: forkInboxTasks(inbox, now),
    snoozed: inbox.items.filter((entry) => isForkBotItemSnoozed(entry.item, now)),
  };
}

type Task = ReturnType<typeof forkInboxTasks>[number];

function taskRequest(
  { item }: Task,
  thread: EnvironmentThreadShell,
  done: string,
): ThreadPendingUserInput {
  return {
    requestId: RuntimeRequestId.make("fork:task:" + item.id),
    createdAt: thread.botReport?.reportedAt ?? thread.updatedAt,
    responseCapability: "message",
    responseMode: "message",
    dismissible: true,
    questions: [
      {
        id: item.id,
        header: item.summary,
        question: item.kind === "do" ? item.summary : item.question,
        ...(item.kind === "decide" ? { forkContext: item.context } : {}),
        options:
          item.kind === "do" ? [{ label: done, description: done, value: "Done" }] : item.options,
        multiSelect: item.multiSelect ?? false,
        allowCustomAnswer: true,
        required: true,
      },
    ],
  };
}

export function ForkThreadTasks({
  thread,
  inline = false,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly inline?: boolean;
}) {
  const gt = useGT();
  const { tasks, snoozed } = useForkWaiting();
  const own = (entry: { environmentId: string; threadId: string }) =>
    entry.environmentId === thread.environmentId && entry.threadId === thread.id;
  const entries = tasks.filter(own);
  const asleep = snoozed.filter(own);
  const requests = entries.map((entry) => taskRequest(entry, thread, gt`Done`));
  const [selected, select] = useState<RuntimeRequestId | null>(null);
  const index = requests.findIndex((request) => request.requestId === selected);
  const active = inline && index < 0 ? 0 : index;
  const request = requests[active];
  const entry = entries[active];
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const snooze = useAtomCommand(threadEnvironment.snoozeBotItem);
  const changeSnooze = async (itemId: string, snoozedUntil: string | null) => {
    const result = await snooze({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, itemId, snoozedUntil },
    });
    if (result._tag === "Failure") Dialog.alert(gt`An error occurred.`, gt`Try again.`);
    else appAtomRegistry.refresh(queue({ environmentId: thread.environmentId, input: {} }));
  };
  if (!requests.length && !asleep.length) return null;
  return (
    <View className="shrink-0">
      {(!inline || requests.length > 1) && (
        <ForkInboxBar
          choices={requests}
          selected={request?.requestId ?? null}
          select={(id) => select(selected === id ? null : id)}
        />
      )}
      {entry && request && (
        <TaskCard
          key={forkBotItemKey(entry)}
          entry={entry}
          thread={thread}
          request={request}
          canOperate={canOperate}
          snooze={(until) => void changeSnooze(entry.item.id, until)}
        />
      )}
      {asleep.length > 0 && (
        <ScrollView
          horizontal
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          contentContainerClassName="items-center gap-2 px-4 py-1.5"
        >
          {asleep.map(({ item }) => (
            <Chip
              key={item.id}
              label={gt`Unsnooze` + " " + item.summary}
              disabled={!canOperate}
              onPress={() => void changeSnooze(item.id, null)}
            />
          ))}
        </ScrollView>
      )}
    </View>
  );
}

function TaskCard({
  entry,
  thread,
  request,
  canOperate,
  snooze,
}: {
  readonly entry: Task;
  readonly thread: EnvironmentThreadShell;
  readonly request: ThreadPendingUserInput;
  readonly canOperate: boolean;
  readonly snooze: (until: string) => void;
}) {
  const gt = useGT();
  const key = forkBotItemKey(entry);
  const busy = busyAtom(key);
  const sending = useAtomValue(busy);
  const [showSnooze, setShowSnooze] = useState(false);
  const { height } = useWindowDimensions();
  const maxHeight = useDerivedValue(() => height * 0.48);
  const progress = useSharedValue(1);
  const coverage = useSharedValue(0);
  const question = request.questions[0]!;
  const draft = useAtomValue(draftsAtom).get(key);
  const drafts = draft ? { [question.id]: draft } : {};
  const answers = buildPendingUserInputAnswers(request.questions, drafts);
  const setDraft = (value: PendingUserInputDraftAnswer) =>
    appAtomRegistry.update(draftsAtom, (current) => new Map(current).set(key, value));
  const start = useForkReply(thread.environmentId, thread.id);
  const reply = async (text: string) => {
    if (!canOperate || appAtomRegistry.get(busy)) return;
    appAtomRegistry.set(busy, true);
    const success = await start(text).finally(() => appAtomRegistry.set(busy, false));
    if (!success) return;
    forkInbox.markSubmitted(appAtomRegistry, entry, thread.botReport?.reportedAt ?? "");
    appAtomRegistry.update(draftsAtom, (current) => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  };
  return (
    <View className="px-4">
      <PendingUserInputCard
        inline
        textOnly
        environmentId={thread.environmentId}
        threadId={thread.id}
        workspaceRoot={thread.worktreePath}
        canOperateThread={canOperate}
        pendingUserInput={request}
        maxHeight={maxHeight}
        collapsed={false}
        onToggleCollapsed={() => {}}
        cardProgress={progress}
        cardCoverage={coverage}
        drafts={drafts}
        answers={answers}
        respondingUserInputId={sending ? request.requestId : null}
        onSelectOption={(_, q, value) =>
          setDraft(togglePendingUserInputOptionSelection(q, draft, value))
        }
        onChangeCustomAnswer={(_, __, value) =>
          setDraft(setPendingUserInputCustomAnswer(question, draft, value))
        }
        onSubmit={async () => {
          const answer = answers?.[question.id];
          if (answer !== undefined) await reply(forkBotItemAnswer(question.id, answer));
        }}
        onDismiss={() => reply(forkBotItemDismiss(question.id))}
      />
      <Button
        label={gt`Snooze`}
        tone="text"
        disabled={!canOperate || sending}
        onPress={() => setShowSnooze(true)}
      />
      {showSnooze && <CustomSnoozeSheet onClose={() => setShowSnooze(false)} onSnooze={snooze} />}
    </View>
  );
}
