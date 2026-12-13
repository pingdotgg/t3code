import {
  forkInboxLabel,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { truncateEnd } from "@t3tools/client-runtime/thread-pull-requests";
import { MenuChips } from "../../ui/MenuChips.tsx";

export function ForkInboxBar(props: {
  readonly choices: readonly ThreadPendingUserInput[];
  readonly selected?: string;
  readonly select: (id: string) => void;
}) {
  if (!props.choices.length) return null;
  return (
    <MenuChips
      inset={props.selected === undefined ? 16 : 4}
      groups={props.choices.map((request) => ({
        id: request.requestId,
        label: truncateEnd(
          (props.choices.length === 1 ? request.questions[0]?.question : forkInboxLabel(request)) ??
            "",
          24,
        ),
        icon: props.selected === undefined ? "chevron.up" : "questionmark.bubble",
        active: props.selected === request.requestId,
        onPress: () => props.select(request.requestId),
      }))}
    />
  );
}
