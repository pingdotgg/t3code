import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { setQuestionSnooze } from "./ForkQuestionSnooze.tsx";
import {
  forkInboxLabel,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { truncateEnd } from "@t3tools/client-runtime/thread-pull-requests";
import { MenuChips } from "../../ui/MenuChips.tsx";

export function ForkInboxBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly sleeping: ReadonlySet<string>;
  readonly choices: readonly ThreadPendingUserInput[];
  readonly selected?: string;
  readonly select: (id: string) => void;
}) {
  const m = useMessages();
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  if (!props.choices.length) return null;
  return (
    <MenuChips
      inset={props.selected === undefined ? 16 : 4}
      groups={props.choices.map((request) => {
        const asleep = props.sleeping.has(request.requestId);
        return {
          id: request.requestId,
          label:
            (asleep ? (canOperate ? m(msg("Wake now")) : m(msg("Later"))) + " · " : "") +
            truncateEnd(
              (props.choices.length === 1 && !request.questions[0]?.forkRevision
                ? request.questions[0]?.question
                : forkInboxLabel(request)) ?? "",
              24,
            ),
          icon: asleep
            ? "clock"
            : props.selected === undefined
              ? "chevron.up"
              : "questionmark.bubble",
          active: !asleep && props.selected === request.requestId,
          onPress: () => {
            if (!asleep) props.select(request.requestId);
            else if (canOperate) void setQuestionSnooze(props.threadRef, request, null);
          },
        };
      })}
    />
  );
}
