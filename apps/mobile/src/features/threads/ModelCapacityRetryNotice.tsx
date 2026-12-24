import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  capacityRetryLabel,
  getModelCapacityRetry,
  type ModelCapacityRetry,
} from "@t3tools/shared/modelCapacityRetry";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useMemo, useState } from "react";
import { T } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { environmentThreadDetails } from "../../state/threads";

const NO_THREAD_ATOM = Atom.make(null).pipe(Atom.withLabel("mobile-capacity-retry:no-thread"));

export function ModelCapacityRetryNotice({
  threadRef,
  thread,
  onCancel,
}: {
  threadRef: ScopedThreadRef | null;
  thread: EnvironmentThreadShell;
  onCancel: () => void;
}) {
  const turnItems = useAtomValue(
    threadRef === null ? NO_THREAD_ATOM : environmentThreadDetails.threadAtom(threadRef),
  )?.projection.turnItems;
  const retry = useMemo(
    () => getModelCapacityRetry(turnItems ?? [], thread.runtime?.activeRunId),
    [turnItems, thread.runtime?.activeRunId],
  );
  if (!retry) return null;
  return (
    <CapacityRetryNotice key={retry.retryAt ?? "retrying"} retry={retry} onCancel={onCancel} />
  );
}

function CapacityRetryNotice({
  retry,
  onCancel,
}: {
  retry: ModelCapacityRetry;
  onCancel: () => void;
}) {
  const [now, setNow] = useState(Date.now);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to the wall clock while a retry countdown is visible.
  useEffect(() => {
    if (!retry.retryAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [retry.retryAt]);
  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-composer-panel p-3">
      <Text className="text-sm text-foreground">{capacityRetryLabel(retry, now)}</Text>
      <Pressable
        accessibilityRole="button"
        className="min-h-12 self-start justify-center rounded-lg bg-primary px-3"
        onPress={onCancel}
      >
        <Text className="text-sm font-t3-medium text-primary-foreground">
          <T>Cancel retry</T>
        </Text>
      </Pressable>
    </View>
  );
}
