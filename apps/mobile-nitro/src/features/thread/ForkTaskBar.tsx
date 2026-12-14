import { useAtomValue } from "@effect/atom-react";
import {
  forkBotItemAnswer,
  forkBotItemDismiss,
  forkBotItemKey,
  type forkInboxTasks,
} from "@t3tools/client-runtime/state/fork-bots";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { truncateEnd } from "@t3tools/client-runtime/thread-pull-requests";
import { AuthOrchestrationOperateScope, RuntimeRequestId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { forkInbox, markSubmitted, useForkInbox, sendInboxMessage } from "../../state/forkInbox.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { MenuChips } from "../../ui/MenuChips.tsx";
import { chooseCustomSnooze } from "../home/threadListActions.ts";
import { PendingUserInputCard, RequestError } from "./RequestCards.tsx";

type Task = ReturnType<typeof forkInboxTasks>[number];

export function ForkTaskBar({
  thread,
  inline,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly inline?: boolean;
}) {
  const { pending, sleeping } = useForkInbox();
  const tasks = pending(thread);
  const [selected, select] = useState<string | null>(null);
  const active =
    tasks.find((task) => forkBotItemKey(task) === selected) ?? (inline ? tasks[0] : null);
  const snoozed = sleeping.filter(
    (entry) => entry.environmentId === thread.environmentId && entry.threadId === thread.id,
  );
  const canOperate = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  const m = useMessages();
  if (!tasks.length && !snoozed.length) return null;
  if (active && !inline)
    return (
      <TaskCard
        key={forkBotItemKey(active)}
        thread={thread}
        entry={active}
        onBack={() => select(null)}
      />
    );
  return (
    <View layout={{ gap: 8 }}>
      {(tasks.length > 1 || !inline || snoozed.length > 0) && (
        <MenuChips
          inset={0}
          groups={[
            ...tasks.map((task) => ({
              id: forkBotItemKey(task),
              label: truncateEnd(task.item.summary, 26),
              active: task === active,
              icon: task.item.kind === "do" ? "checklist" : "questionmark.bubble",
              onPress: () => select(forkBotItemKey(task)),
            })),
            ...snoozed.map((entry) => ({
              id: forkBotItemKey(entry),
              label: m(msg("Wake now")) + " · " + truncateEnd(entry.item.summary, 20),
              icon: "clock",
              active: false,
              onPress: () => {
                if (canOperate) void snooze(thread, entry.item.id, null);
              },
            })),
          ]}
        />
      )}
      {active ? <TaskCard key={forkBotItemKey(active)} thread={thread} entry={active} /> : null}
    </View>
  );
}

async function snooze(thread: EnvironmentThreadShell, itemId: string, snoozedUntil: string | null) {
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.snoozeBotItem, {
    environmentId: thread.environmentId,
    input: { threadId: thread.id, itemId, snoozedUntil },
  });
  if (result._tag === "Success")
    appAtomRegistry.refresh(forkInbox.queue({ environmentId: thread.environmentId, input: {} }));
}

function TaskCard({
  thread,
  entry,
  onBack,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly entry: Task;
  readonly onBack?: () => void;
}) {
  const { item, environmentId } = entry;
  const threadRef = { environmentId, threadId: thread.id };
  const source = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef))?.projection
    .thread;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lock = useRef(false);
  const m = useMessages();
  const done = m(msg("Done"));
  const submit = async (text: string) => {
    if (!canOperate || !source || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      if (await sendInboxMessage(threadRef, text)) {
        markSubmitted(entry, thread.botReport?.reportedAt ?? "");
        onBack?.();
      } else setError(m(msg("Could not send the answer")));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const delay = async () => {
    const until = await chooseCustomSnooze();
    if (until) await snooze(thread, item.id, until);
  };
  return (
    <PendingUserInputCard
      threadRef={threadRef}
      inline={!onBack}
      onBackToChat={onBack}
      canOperate={canOperate && !!source}
      onStop={null}
      composerShowsStop={false}
      request={{
        requestId: RuntimeRequestId.make("bot-item:" + forkBotItemKey(entry)),
        createdAt: thread.botReport?.reportedAt ?? thread.updatedAt,
        responseCapability: "message",
        dismissible: true,
        questions: [
          {
            id: item.id,
            header: "",
            question: item.kind === "do" ? item.summary : item.question,
            ...(item.context ? { forkContext: item.context } : {}),
            options: item.kind === "do" ? [{ label: done, description: done }] : item.options,
            multiSelect: item.multiSelect ?? false,
            allowCustomAnswer: true,
          },
        ],
      }}
      task={{
        busy,
        submit: (answers) => {
          const answer = answers[item.id];
          if (answer !== undefined) void submit(forkBotItemAnswer(item.id, answer));
        },
        dismiss: () => void submit(forkBotItemDismiss(item.id)),
        footer: (
          <>
            <RequestError message={error} />
            {item.kind === "decide" && (
              <Button
                tone="text"
                fullWidth
                disabled={!canOperate || busy}
                label={m(msg("Snooze until"))}
                onPress={() => void delay()}
              />
            )}
          </>
        ),
      }}
    />
  );
}
