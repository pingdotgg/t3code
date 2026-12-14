import { useGT } from "gt-react-native";
import { ScrollView } from "react-native";
import type { RuntimeRequestId } from "@t3tools/contracts";
import {
  forkInboxLabel,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { Chip } from "../../components/ui/Chip";
import { useControlTheme } from "../../components/ui/useControlTheme";

export interface ForkInboxBarProps {
  readonly snoozed?: readonly ThreadPendingUserInput[];
  readonly updatingId?: RuntimeRequestId | null;
  readonly onWake?: (request: ThreadPendingUserInput) => void;
  readonly onLater?: ((until: string) => void) | undefined;
  readonly choices: readonly ThreadPendingUserInput[];
  readonly selected: RuntimeRequestId | null;
  readonly select: (id: RuntimeRequestId | null) => void;
}
export function ForkInboxBar({
  choices,
  selected,
  select,
  snoozed = [],
  onWake,
  updatingId,
}: ForkInboxBarProps) {
  const { colorScheme } = useControlTheme();
  const gt = useGT();
  if (!choices.length && !snoozed.length) return null;
  const single = choices.length + snoozed.length === 1;
  return (
    <ScrollView
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
      contentContainerClassName={
        single ? "grow items-center justify-center py-1.5" : "items-center gap-2 px-4 py-1.5"
      }
    >
      {choices.map((request) => {
        const question = request.questions[0]?.question;
        const label =
          single && !request.questions[0]?.forkRevision ? question : forkInboxLabel(request);
        return (
          <Chip
            key={request.requestId}
            glass={selected === null}
            colorScheme={colorScheme}
            trailingIcon={selected === null ? "chevron.up" : undefined}
            selected={selected === request.requestId}
            label={label ?? ""}
            accessibilityLabel={question ?? label ?? ""}
            onPress={() => select(request.requestId)}
          />
        );
      })}
      {snoozed.map((request) => (
        <Chip
          key={request.requestId}
          icon="clock"
          label={gt`Unsnooze` + " " + (request.questions[0]?.question ?? "")}
          disabled={!onWake || updatingId != null}
          onPress={() => onWake?.(request)}
        />
      ))}
    </ScrollView>
  );
}
