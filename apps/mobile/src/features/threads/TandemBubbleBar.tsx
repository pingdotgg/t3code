import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { tandemBoard } from "../../state/tandemTasks";
import { useAtomCommand } from "../../state/use-atom-command";
import { ReadOnlyComposerBar } from "./ReadOnlyComposerBar";

/** Stands in for the composer on a bubble: the live session writes to it, not the user. */
export function TandemBubbleBar({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const canWrite = useAtomValue(tandemBoard.promote.permissionAtom(environmentId));
  const promote = useAtomCommand(tandemBoard.promote);
  return (
    <ReadOnlyComposerBar>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={1} className="font-t3-bold text-sm text-foreground">
          {gt`Tandem live session`}
        </Text>
        <Text numberOfLines={1} className="font-sans text-xs text-foreground-secondary">
          {gt`Keep it as a thread to reply here`}
        </Text>
      </View>
      <Button
        label={gt`Keep as a thread`}
        tone="secondary"
        disabled={!canWrite}
        onPress={() => void promote({ environmentId, input: { threadId } })}
      />
    </ReadOnlyComposerBar>
  );
}
