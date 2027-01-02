import { useAtomValue } from "@effect/atom-react";
import type { PendingThreadRequestResponse } from "@t3tools/client-runtime/platform";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/** The response to `requestId` that waits on this device for a connection. */
export function useQueuedRequestResponse(
  environmentId: EnvironmentId,
  requestId: RuntimeRequestId,
): PendingThreadRequestResponse | null {
  return useAtomValue(
    threadEnvironment.queuedRequestsAtom,
    (queued) =>
      queued.find(
        (entry) => entry.environmentId === environmentId && entry.requestId === requestId,
      ) ?? null,
  );
}

/** Stands in for a request's buttons while its response waits, with the way to take it back. */
export function QueuedRequestResponse(props: {
  readonly response: PendingThreadRequestResponse;
  readonly onCancel?: () => void;
}) {
  const gt = useGT();
  const cancel = useAtomCommand(threadEnvironment.cancelQueuedRequest, "cancel queued response");
  const { environmentId, threadId, requestId, attempted } = props.response;
  return (
    <View className="min-w-0 flex-row items-center justify-between gap-2 rounded-2xl bg-subtle px-3.5 py-2.5">
      <Text className="flex-1 font-t3-medium text-sm text-foreground-secondary">
        {gt`Queued to send on reconnect`}
      </Text>
      {attempted ? null : (
        <Button
          label={gt`Cancel`}
          tone="text"
          onPress={() => {
            props.onCancel?.();
            void cancel({ environmentId, input: { threadId, requestId } });
          }}
        />
      )}
    </View>
  );
}
