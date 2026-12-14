import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { useThreadListNow } from "../../state/threadList.ts";
import { dismissUserInput, whileResponding } from "../../state/threadRequests.ts";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads.ts";
import { View } from "nitro-ui-renderer";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseCustomSnooze } from "../home/threadListActions.ts";

export function useSleepingQuestions(choices: readonly ThreadPendingUserInput[]) {
  const times = choices.map(({ questions }) => ({
    snoozedUntil: questions[0]?.forkSnoozedUntil ?? null,
  }));
  const now = Date.parse(useThreadListNow(times));
  const sleeping = new Set<string>();
  for (const request of choices) {
    const q = request.questions[0];
    if (q?.forkRevision !== undefined && q.forkSnoozedUntil && Date.parse(q.forkSnoozedUntil) > now)
      sleeping.add(request.requestId);
  }
  return sleeping;
}

export function setQuestionSnooze(
  ref: ScopedThreadRef,
  request: ThreadPendingUserInput,
  snoozedUntil: string | null,
) {
  const original = request.questions[0];
  const revision = original?.forkRevision;
  if (
    revision === undefined ||
    !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
  )
    return;
  // The native date chooser can remain open across edits or an answer on another device.
  const latest = appAtomRegistry
    .get(environmentThreadDetails.pendingRequestsAtom(ref))
    ?.userInputs.find((r) => r.requestId === request.requestId)?.questions[0];
  if (latest?.forkRevision !== revision || latest.forkSnoozedUntil !== original?.forkSnoozedUntil)
    return;
  return whileResponding(request.requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.snoozeUserInput, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId: request.requestId, revision, snoozedUntil },
    }),
  );
}

export function ForkQuestionLater(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly disabled: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const later = async () => {
    const until = await chooseCustomSnooze();
    if (until) await setQuestionSnooze(props.threadRef, props.request, until);
  };
  const items = [
    {
      id: "later",
      title: m(msg({ context: "verb, confirm button" })`Snooze`),
      systemImage: "clock",
      on: false,
      group: "",
      disabled: props.disabled,
    },
    ...(props.request.dismissible
      ? [
          {
            id: "dismiss",
            title: m(msg("Dismiss without answering")),
            on: false,
            group: "",
            destructive: true,
            disabled: props.disabled,
          },
        ]
      : []),
  ];
  return (
    <View layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
      <Icon name="ellipsis" size={17} color={props.disabled ? theme.tertiary : theme.icon} />
      <MenuOverlay
        accessibilityTitle={m(msg("More actions"))}
        items={items}
        onSelect={(id) => {
          if (props.disabled) return;
          if (id === "later") void later();
          if (id === "dismiss") void dismissUserInput(props.threadRef, props.request);
        }}
      />
    </View>
  );
}
