import { ScrollView } from "react-native";
import type { RuntimeRequestId } from "@t3tools/contracts";
import {
  forkInboxLabel,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import { Chip } from "../../components/ui/Chip";
import { useControlTheme } from "../../components/ui/useControlTheme";

export interface ForkInboxBarProps {
  readonly choices: readonly ThreadPendingUserInput[];
  readonly selected: RuntimeRequestId | null;
  readonly select: (id: RuntimeRequestId | null) => void;
}
export function ForkInboxBar({ choices, selected, select }: ForkInboxBarProps) {
  const { colorScheme } = useControlTheme();
  if (!choices.length) return null;
  const single = choices.length === 1;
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
        const label = single ? question : forkInboxLabel(request);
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
    </ScrollView>
  );
}
